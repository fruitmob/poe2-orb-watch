// Shared by the scanner page (browser) and scan.mjs (Node): turns poe.ninja's
// Currency Exchange figures into "buy this with X, sell it for Y" calls.
//
// The idea it looks for: the same item is traded against Divines, Chaos and
// Exalted in three separate order books, and they often disagree. Buy where it
// is cheap, post it for sale where it is dear.

export const SCAN_DEFAULTS = {
  minGap: 0.12,         // smallest gap worth acting on
  strongGap: 0.20,      // a gap this wide, held since yesterday, is a clear buy
  minPairVolume: 100,   // Divines' worth traded per day in a pair before it counts
  hotRise: 0.40,        // buy-side price up this much in a day = a bet on the item
  maxDrop: -0.10,       // buy-side price falling faster than this = stay out
  maxCurrencyDrift: 0.20, // a currency that moved this much against the Divine in a day is not steady
  minProfit: 0.05,      // a position showing less than this is not worth listing
  staleHours: 4,        // scan older than this = don't trust the calls
};

export const CURRENCIES = {
  divine: { name: 'Divine', plural: 'Divines' },
  chaos: { name: 'Chaos', plural: 'Chaos' },
  exalted: { name: 'Exalted', plural: 'Exalted' },
};

const DAY = 86400000;

// Divines one unit of `cur` was worth on `date`.
function inDivines(scan, cur, date) {
  if (cur === 'divine') return 1;
  return scan.days?.[date]?.[cur] ?? null;
}

// One pair's figures for one day: { cur, raw, value (in Divines), vol }.
function leg(scan, item, cur, date) {
  const row = (item.p?.[cur] || []).find((r) => r[0] === date);
  if (!row) return null;
  const k = inDivines(scan, cur, date);
  if (!k || !(row[1] > 0)) return null;
  return { cur, raw: row[1], value: row[1] * k, vol: row[2] || 0 };
}

function legsFor(scan, item, date, minVol) {
  return Object.keys(CURRENCIES)
    .map((cur) => leg(scan, item, cur, date))
    .filter((l) => l && l.vol >= minVol);
}

export function scanDates(scan) {
  return Object.keys(scan.days || {}).sort().reverse();
}

// How much of today's (UTC) trading the scan has seen, 0.25 to 1.
function dayFraction(scan, date) {
  const t = Date.parse(scan.t), start = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(t) || !Number.isFinite(start)) return 1;
  return Math.min(1, Math.max(0.25, (t - start) / DAY));
}

export function analyzeItem(scan, item, opts = {}) {
  const o = { ...SCAN_DEFAULTS, ...opts };
  const dates = scanDates(scan);
  if (!dates.length) return null;

  // Use today's figures if both sides have traded enough, else yesterday's.
  let basis = null, legs = [];
  for (const [i, date] of dates.slice(0, 2).entries()) {
    const need = o.minPairVolume * (i === 0 ? dayFraction(scan, date) : 1);
    legs = legsFor(scan, item, date, need);
    if (legs.length >= 2) { basis = { date, index: i }; break; }
  }
  if (!basis) return { item, signal: 'thin', gap: null };

  // Prefer currencies that are holding their value against the Divine. A daily
  // average in a currency that moved a fifth in a day is not a price you can get.
  const prevOf = dates[basis.index + 1];
  const drift = (cur) => {
    const a = inDivines(scan, cur, basis.date), b = prevOf ? inDivines(scan, cur, prevOf) : null;
    return a && b ? Math.abs(a / b - 1) : 0;
  };
  const steady = legs.filter((l) => drift(l.cur) <= o.maxCurrencyDrift);
  const dearest = (list) => list.reduce((a, b) => (b.value > a.value ? b : a));
  const cheapest = (list) => list.reduce((a, b) => (b.value < a.value ? b : a));
  let sell = dearest(legs), buy = cheapest(legs);
  if (steady.length >= 2 && dearest(steady).value / cheapest(steady).value - 1 >= o.minGap) {
    sell = dearest(steady); buy = cheapest(steady);
  } else if (steady.length) {
    // Never end a loop in the fast-moving currency if a steady one is on offer.
    const s = dearest(steady);
    if (s.cur !== buy.cur) sell = s;
  }
  const gap = sell.value / buy.value - 1;
  const shaky = drift(buy.cur) > o.maxCurrencyDrift || drift(sell.cur) > o.maxCurrencyDrift;

  // The same two order books on earlier days.
  const gapOn = (date) => {
    const s = leg(scan, item, sell.cur, date), b = leg(scan, item, buy.cur, date);
    if (!s || !b || s.vol < o.minPairVolume / 4 || b.vol < o.minPairVolume / 4) return null;
    return s.value / b.value - 1;
  };
  let heldDays = 0;
  for (const date of dates.slice(basis.index)) {
    const g = gapOn(date);
    if (g === null || g < o.minGap) break;
    heldDays++;
  }
  const prevDate = dates[basis.index + 1];
  const prevGap = prevDate ? gapOn(prevDate) : null;
  const prevBuy = prevDate ? leg(scan, item, buy.cur, prevDate) : null;
  // How the item itself moved since the day before, measured in Chaos so the
  // buying currency's own slide doesn't read as the item rising.
  const chaosNow = inDivines(scan, 'chaos', basis.date), chaosPrev = prevDate ? inDivines(scan, 'chaos', prevDate) : null;
  const change = prevBuy && chaosNow && chaosPrev ? (buy.value / chaosNow) / (prevBuy.value / chaosPrev) - 1 : null;
  const changeDiv = prevBuy ? buy.value / prevBuy.value - 1 : null;

  let signal;
  if (gap < o.minGap) signal = 'none';
  else if (change !== null && change <= o.maxDrop) signal = 'falling';
  else if (change !== null && change >= o.hotRise) signal = 'hot';
  else if (gap >= o.strongGap && prevGap !== null && prevGap >= o.minGap && !shaky) signal = 'buy';
  else signal = 'test';

  return {
    item, signal, gap, prevGap, heldDays, basis: basis.index === 0 ? 'today' : 'yesterday',
    buy, sell, change, changeDiv, shaky,
    order: orderFor(scan, buy, sell, basis.date),
  };
}

// Whole-number amounts for the exchange's "I have / I want" boxes.
// `rate` is currency per item.
// Largest lot worth suggesting, in each currency.
const MAX_LOT = { divine: 20, chaos: 80, exalted: 500 };

export function ratio(rate, cur = 'divine') {
  if (!(rate > 0)) return null;
  const maxCurrency = MAX_LOT[cur] || 12;
  // Smallest lot whose price lands between 3% under and just over the going rate.
  let best = null;
  for (let currency = 1; currency <= maxCurrency; currency++) {
    const exact = currency / rate;
    for (const items of [Math.floor(exact), Math.ceil(exact)]) {
      if (items < 1) continue;
      const err = currency / items / rate - 1;
      if (err >= -0.03 && err <= 0.005) return { items, currency };
      // Failing that, the closest price that is not above the going rate.
      const score = err > 0.005 ? 1 + err : -err;
      if (!best || score < best.score) best = { items, currency, score };
    }
  }
  return { items: best.items, currency: best.currency };
}

function orderFor(scan, buy, sell, date) {
  const ask = ratio(sell.raw, sell.cur);
  if (!ask) return null;
  // What that many items cost on the buy side, and what the sale is worth
  // once turned back into the buying currency.
  const cost = ask.items * buy.raw;
  const sellInDiv = ask.currency * (inDivines(scan, sell.cur, date) || 0);
  const buyInDiv = inDivines(scan, buy.cur, date) || 0;
  const back = buyInDiv > 0 ? sellInDiv / buyInDiv : null;
  return {
    items: ask.items, askAmount: ask.currency, cost,
    back, profit: back !== null ? back - cost : null,
    edge: back !== null && cost > 0 ? back / cost - 1 : null,
    // Lowest price per item, in the selling currency, that still gets the cost back.
    floor: sellInDiv > 0 ? (cost * buyInDiv) / ask.items / (inDivines(scan, sell.cur, date) || 1) : null,
  };
}

const RANK = { buy: 0, test: 1, hot: 2, falling: 3, none: 4, thin: 5 };

export function analyzeScan(scan, opts = {}) {
  const core = new Set(['divine', 'chaos', 'exalted']);
  const rows = (scan.items || [])
    .filter((it) => !(it.type === 'Currency' && core.has(it.id)))
    .map((it) => analyzeItem(scan, it, opts))
    .filter(Boolean);
  rows.sort((a, b) => (RANK[a.signal] - RANK[b.signal]) || ((b.gap ?? -1) - (a.gap ?? -1)));

  // Market-wide: how much more things fetch in Divines than in Chaos.
  const o = { ...SCAN_DEFAULTS, ...opts };
  const dates = scanDates(scan);
  const medianOn = (date, need) => {
    if (!date) return null;
    const gaps = [];
    for (const it of scan.items || []) {
      if (it.type === 'Currency' && core.has(it.id)) continue;
      const d = leg(scan, it, 'divine', date), c = leg(scan, it, 'chaos', date);
      if (d && c && d.vol >= need && c.vol >= need) gaps.push(d.value / c.value - 1);
    }
    gaps.sort((a, b) => a - b);
    return gaps.length >= 5 ? { median: gaps[Math.floor(gaps.length / 2)], count: gaps.length } : null;
  };
  const today = dates[0] ? medianOn(dates[0], o.minPairVolume * dayFraction(scan, dates[0]) / 4) : null;
  const yesterday = medianOn(dates[1], o.minPairVolume / 4);

  // Core rates, per Divine, by day.
  const rates = dates.slice(0, 4).map((date) => ({
    date,
    chaos: scan.days[date].chaos ? 1 / scan.days[date].chaos : null,
    exalted: scan.days[date].exalted ? 1 / scan.days[date].exalted : null,
  }));

  return { rows, market: { today, yesterday }, rates };
}

// A position the user bought: what to do with it now.
// pos: { id, qty, paid (per item), cur, divRate (Divines per unit of cur when bought) }
export function positionCall(scan, row, pos, opts = {}) {
  const o = { ...SCAN_DEFAULTS, ...opts };
  if (!row || !row.sell) return { call: 'unknown', text: 'This item is not in the latest scan, so there is no price to judge it by.' };
  const dates = scanDates(scan);
  const date = row.basis === 'today' ? dates[0] : dates[1];
  const costDiv = pos.paid * (pos.divRate || inDivines(scan, pos.cur, date) || 0);
  if (!(costDiv > 0)) return { call: 'unknown', text: 'No purchase price recorded.' };

  // Every way out, valued in Divines per item.
  const exits = Object.keys(CURRENCIES)
    .map((cur) => leg(scan, row.item, cur, date))
    .filter((l) => l && l.vol >= o.minPairVolume / 4)
    .sort((a, b) => b.value - a.value);
  if (!exits.length) return { call: 'unknown', text: 'Too little trading to price it.' };
  const best = exits[0];
  const profit = best.value / costDiv - 1;
  const quick = exits.find((l) => l.cur === 'chaos') || exits[exits.length - 1];
  const quickProfit = quick.value / costDiv - 1;
  const out = { best, profit, quick, quickProfit, costDiv, ask: ratio(best.raw, best.cur) };

  if (profit >= o.minProfit) {
    return { ...out, call: 'sell', text: `List it for ${CURRENCIES[best.cur].plural} now.` };
  }
  if (row.change !== null && row.change <= o.maxDrop) {
    return { ...out, call: 'exit', text: `The price is falling and the gap has closed. Selling for ${CURRENCIES[quick.cur].plural} gets out fastest.` };
  }
  if (profit >= 0) {
    return { ...out, call: 'hold', text: 'The gap has narrowed to about break-even. Keep the order up, or wait for the next scan.' };
  }
  return { ...out, call: 'hold-loss', text: 'Under what you paid on every side right now. Holding is a bet that it comes back.' };
}

// --- alerts -------------------------------------------------------------------

const keyOf = (row) => row.item.type + '/' + row.item.id;

// Which buy calls are new since the last scans. `state.buys` maps an item to
// when it was last seen as a buy; an item that drops off and comes back inside
// `realertHours` is not announced twice.
export function newBuys(rows, state, nowMs, realertHours = 12) {
  const quiet = realertHours * 3600000;
  const seen = { ...(state?.buys || {}) };
  const fresh = [];
  for (const row of rows) {
    if (row.signal !== 'buy') continue;
    const key = keyOf(row);
    if (!(key in seen) || nowMs - seen[key] >= quiet) fresh.push(row);
    seen[key] = nowMs;
  }
  for (const key of Object.keys(seen)) {
    if (nowMs - seen[key] >= quiet) delete seen[key];
  }
  return { fresh, state: { buys: seen } };
}

// One line of plain text per new buy, for a chat message.
export function buyLine(row) {
  const o = row.order;
  const plural = (cur, n) => (n === 1 ? CURRENCIES[cur].name : CURRENCIES[cur].plural);
  let line = `**${row.item.name}**: about ${pct(o?.edge ?? row.gap)} a loop. `
    + `Buy with ${CURRENCIES[row.buy.cur].plural} at about ${amount(row.buy.raw)} each`;
  if (o) line += `, post ${o.items} for ${o.askAmount} ${plural(row.sell.cur, o.askAmount)}`;
  line += '.';
  if (row.heldDays > 1) line += ` Gap has held ${row.heldDays} days.`;
  return line;
}

// --- formatting ---------------------------------------------------------------

export function pct(v, digits = 0) {
  if (v == null || !Number.isFinite(v)) return '—';
  const n = v * 100;
  const s = Math.abs(n) < 0.05 ? '0' : Math.abs(n).toFixed(Math.abs(n) < 10 ? Math.max(digits, 1) : digits);
  return (n > 0.05 ? '+' : n < -0.05 ? '−' : '') + s + '%';
}

export function amount(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1000) return Math.round(v).toLocaleString('en-US');
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  if (a >= 0.1) return v.toFixed(3);
  return v.toPrecision(2);
}

export function money(v, cur) {
  return `${amount(v)} ${v === 1 ? CURRENCIES[cur].name : CURRENCIES[cur].plural}`;
}
