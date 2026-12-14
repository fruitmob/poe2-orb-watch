// Reads poe.ninja's Currency Exchange figures for the current league and writes
// data/scan.json: for each busy item, what it trades for against Divines, Chaos
// and Exalted, day by day. The scanner page turns that into buy and sell calls.
//
//   node scan.mjs            scan and write data/scan.json
//   node scan.mjs --dry-run  scan, print the calls, write nothing
//
// If DISCORD_WEBHOOK_URL is set, it posts there when an item becomes a buy.
//
// It asks poe.ninja for each category's list, then for one item at a time, with
// a pause between requests. Items whose list figures have not changed since the
// last scan are not asked for again.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { analyzeScan, newBuys, buyLine, pct, amount, CURRENCIES, SCAN_DEFAULTS } from './exchange.mjs';

const DRY = process.argv.includes('--dry-run');
const root = new URL('./', import.meta.url);
const SCAN = new URL('data/scan.json', root);
const ALERTS = new URL('data/scan-alerts.json', root);
const API = 'https://poe.ninja/poe2/api';
const HEADERS = { 'user-agent': 'Mozilla/5.0 (compatible; exchange-scan; hourly personal check)', accept: 'application/json' };

// poe.ninja's exchange categories.
const TYPES = ['Currency', 'Fragments', 'Abyss', 'UncutGems', 'LineageSupportGems', 'Essences', 'SoulCores',
  'Idols', 'Runes', 'Ritual', 'Expedition', 'Delirium', 'Breach', 'Verisium'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJson(url, fallback) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { return fallback; }
}

async function getJson(path, tries = 2) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(API + path, { headers: HEADERS });
    if (res.ok) return res.json();
    if (res.status === 429 && i + 1 < tries) { await sleep(6000); continue; }
    throw new Error(`poe.ninja answered ${res.status} for ${path.split('?')[0]}`);
  }
}

const q = (s) => encodeURIComponent(s).replace(/%20/g, '+');

async function currentLeague(config) {
  if (config.scanner?.league) return config.scanner.league;
  const state = await getJson('/data/index-state');
  const pick = (state.economyLeagues || []).find((l) => l.indexed && !l.hardcore && !l.isPrivate);
  if (!pick) throw new Error('poe.ninja lists no indexed trade league');
  return pick.name;
}

// history rows -> [[date, rate, volume], ...], newest first, a few days deep.
function days(history, keep) {
  return (history || []).slice(0, keep).map((h) => [h.timestamp.slice(0, 10), h.rate, Math.round(h.volumePrimaryValue * 10) / 10]);
}

function pairsOf(details, keep) {
  const out = {};
  for (const p of details.pairs || []) {
    if (CURRENCIES[p.id]) out[p.id] = days(p.history, keep);
  }
  return out;
}

// --- alerts -----------------------------------------------------------------

// Returns true if Discord took the message.
async function postDiscord(lines, config) {
  const hook = process.env.DISCORD_WEBHOOK_URL;
  const page = config.pageUrl ? config.pageUrl.replace(/\/?$/, '/') + 'scanner.html' : '';
  let content = lines.join('\n');
  if (content.length > 1800) content = content.slice(0, content.lastIndexOf('\n', 1800)) + '\n…and more on the page.';
  if (page) content += '\n' + page;
  const res = await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  if (!res.ok) console.error(`Discord answered ${res.status}`);
  return res.ok;
}

// --- main -------------------------------------------------------------------

const config = await readJson(new URL('config.json', root), {});
const set = { minVolume: 60, maxItems: 110, keepDays: 5, pauseMs: 200, reuseHours: 6, alerts: true, realertHours: 12, ...(config.scanner || {}) };
const opts = Object.fromEntries(Object.keys(SCAN_DEFAULTS).filter((k) => k in set).map((k) => [k, set[k]]));

const league = await currentLeague(config);
const prev = await readJson(SCAN, null);
const prevItems = new Map((prev?.league === league ? prev.items : []).map((it) => [it.type + '/' + it.id, it]));
const now = new Date();

// 1. Every category's list: ids, names and total volume.
const listed = [];
let rates = null;
for (const type of TYPES) {
  try {
    const data = await getJson(`/economy/exchange/current/overview?league=${q(league)}&type=${type}`);
    rates ||= data.core?.rates;
    const meta = new Map((data.items || []).map((i) => [i.id, i]));
    for (const line of data.lines || []) {
      const m = meta.get(line.id) || {};
      listed.push({
        type, id: line.id, name: m.name || line.id, detailsId: m.detailsId || line.id,
        vol: line.volumePrimaryValue || 0, sig: `${line.primaryValue}|${line.volumePrimaryValue}`,
      });
    }
  } catch (err) {
    console.error(`Skipped ${type}: ${err.message}`);
  }
  await sleep(set.pauseMs);
}
if (!listed.length) throw new Error('poe.ninja returned no exchange items');

// 2. The busiest items, plus Chaos and Exalted themselves (for each day's rates).
const isCore = (it) => it.type === 'Currency' && (it.id === 'chaos' || it.id === 'exalted');
const wanted = listed
  .filter((it) => isCore(it) || (it.vol >= set.minVolume && !(it.type === 'Currency' && it.id === 'divine')))
  .sort((a, b) => (isCore(b) - isCore(a)) || (b.vol - a.vol))
  .slice(0, set.maxItems + 2);

// 3. Each one's three pairs. Reuse the last scan's copy when nothing moved.
const items = [];
let fetched = 0, reused = 0, failed = 0;
for (const it of wanted) {
  const old = prevItems.get(it.type + '/' + it.id);
  const fresh = old && old.sig === it.sig && now - Date.parse(old.f) < set.reuseHours * 3600000;
  if (fresh) { items.push({ ...old, vol: it.vol }); reused++; continue; }
  try {
    const d = await getJson(`/economy/exchange/current/details?league=${q(league)}&type=${it.type}&id=${q(it.detailsId)}`);
    items.push({
      id: it.id, type: it.type, name: it.name, vol: Math.round(it.vol * 10) / 10, sig: it.sig,
      f: now.toISOString().replace(/\.\d+Z$/, 'Z'), p: pairsOf(d, set.keepDays),
    });
    fetched++;
  } catch (err) {
    failed++;
    if (old) items.push(old);          // keep the older figures over nothing
    if (failed > 12) throw new Error(`too many failed requests (${err.message})`);
  }
  await sleep(set.pauseMs);
}

// 4. What one Chaos and one Exalted were worth in Divines, day by day.
const dayRates = {};
for (const cur of ['chaos', 'exalted']) {
  const item = items.find((it) => it.type === 'Currency' && it.id === cur);
  for (const [date, rate] of item?.p?.divine || []) (dayRates[date] ||= {})[cur] = rate;
}
if (!Object.keys(dayRates).length) throw new Error('could not read the Chaos and Exalted rates');

const scan = {
  source: 'https://poe.ninja/poe2/economy',
  league,
  t: now.toISOString().replace(/\.\d+Z$/, 'Z'),
  rates,
  days: dayRates,
  items,
};

const result = analyzeScan(scan, opts);
const buys = result.rows.filter((r) => r.signal === 'buy');
const tests = result.rows.filter((r) => r.signal === 'test');
const med = result.market.today || result.market.yesterday;

if (DRY) {
  console.log(`${league}: 1 Divine = ${amount(1 / dayRates[Object.keys(dayRates).sort().pop()].chaos)} Chaos`);
  for (const r of result.rows.filter((x) => x.signal !== 'none' && x.signal !== 'thin').slice(0, 25)) {
    console.log(`${r.signal.padEnd(7)} ${r.item.name.padEnd(34)} gap ${pct(r.gap).padStart(5)} (prev ${pct(r.prevGap)}), ` +
      `buy ${amount(r.buy.raw)} ${r.buy.cur}, sell ${amount(r.sell.raw)} ${r.sell.cur}, held ${r.heldDays}d, moved ${pct(r.change)}`);
  }
} else {
  await mkdir(new URL('data/', root), { recursive: true });
  await writeFile(SCAN, JSON.stringify(scan).replace(/\{"id":/g, '\n{"id":').replace(/\]\}$/, '\n]}') + '\n');
}

// Tell Discord about items that have just become a buy. Without a webhook
// nothing is remembered, so the first run with one announces the current list.
let alertNote = '';
if (set.alerts && (process.env.DISCORD_WEBHOOK_URL || DRY)) {
  const before = await readJson(ALERTS, null);
  const known = before?.league === league ? before : null;
  const { fresh, state } = newBuys(result.rows, known, now.getTime(), set.realertHours);
  if (fresh.length) {
    const head = known
      ? (fresh.length === 1 ? '🟢 New buy on the exchange:' : `🟢 ${fresh.length} new buys on the exchange:`)
      : `🟢 Exchange alerts are on. Buys right now (${fresh.length}):`;
    const lines = [head, ...fresh.map(buyLine)];
    if (DRY) {
      console.log('Would alert:\n' + lines.join('\n'));
    } else if (await postDiscord(lines, config)) {
      await writeFile(ALERTS, JSON.stringify({ league, ...state }, null, 2) + '\n');
      alertNote = ` Alerted ${fresh.length}.`;
    } else {
      alertNote = ' Alert failed.';          // state not saved, so the next scan tries again
    }
  } else if (!DRY) {
    await writeFile(ALERTS, JSON.stringify({ league, ...state }, null, 2) + '\n');
  }
}

console.log(`${DRY ? 'Dry run. ' : ''}Scanned ${items.length} items (${fetched} read, ${reused} unchanged${failed ? `, ${failed} failed` : ''}): ` +
  `${buys.length} buy, ${tests.length} worth a test` + (med ? `, Divine prices ${pct(med.median)} over Chaos.` : '.') + alertNote);
