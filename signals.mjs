// Shared by the page (browser) and the scraper (Node): turns a price series
// into a plain call — still dropping, leveled off, climbing, or too early.

export const HOUR = 3600000;
export const DAY = 24 * HOUR;

export const DEFAULTS = {
  fallPerDay: 0.02,   // dropping faster than 2% a day = still falling
  risePerDay: 0.02,   // rising faster than 2% a day = climbing
  trendDays: 3,       // window the daily rate is measured over
  minDaysFalling: 1,  // history needed before calling "still dropping"
  minDaysFlat: 3,     // history needed before calling "leveled off" or "climbing"
  nearLow: 0.05,      // within 5% of the tracked low counts as "at the low"
};

// Last recorded price at or before time t (a list price holds until it changes).
export function priceAt(points, t) {
  let hit = null;
  for (const pt of points) {
    if (pt.t <= t) hit = pt; else break;
  }
  return hit;
}

function pctChange(now, then) {
  return then && then.p > 0 ? now.p / then.p - 1 : null;
}

// points: [{ t: epoch ms, p: price }] sorted oldest first.
export function analyze(points, target = null, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (!points.length) return { state: 'empty' };

  const now = points[points.length - 1];
  const first = points[0];
  const spanDays = (now.t - first.t) / DAY;

  let peak = first, low = first;
  for (const pt of points) {
    if (pt.p > peak.p) peak = pt;
    if (pt.p <= low.p) low = pt;
  }

  const d24 = spanDays >= 1 ? pctChange(now, priceAt(points, now.t - DAY)) : null;
  const d7 = spanDays >= 7 ? pctChange(now, priceAt(points, now.t - 7 * DAY)) : null;

  // Average daily rate over the trend window (or over what we have, if shorter).
  const windowDays = Math.min(o.trendDays, spanDays);
  let ratePerDay = null;
  if (windowDays >= 1) {
    const ref = priceAt(points, now.t - windowDays * DAY);
    if (ref && ref.p > 0) ratePerDay = Math.pow(now.p / ref.p, 1 / windowDays) - 1;
  }

  let state = 'collecting';
  if (ratePerDay !== null) {
    if (spanDays >= o.minDaysFalling && ratePerDay <= -o.fallPerDay) state = 'falling';
    else if (spanDays >= o.minDaysFlat && ratePerDay >= o.risePerDay) state = 'rising';
    else if (spanDays >= o.minDaysFlat) state = 'flat';
  }

  const atLow = now.p <= low.p * (1 + o.nearLow);
  const targetHit = target != null && target > 0 && now.p <= target;

  return {
    state, now, first, spanDays, peak, low, d24, d7, ratePerDay, atLow, targetHit,
    fromPeak: peak.p > 0 ? now.p / peak.p - 1 : null,
    daysUntilCall: state === 'collecting'
      ? Math.max(0, (ratePerDay !== null && ratePerDay <= -o.fallPerDay ? o.minDaysFalling : o.minDaysFlat) - spanDays)
      : 0,
  };
}

// The two orbs this tracker follows. `unit` scales the stored per-orb price
// to the pack size the store quotes.
export const ORBS = [
  { key: 'divine', name: 'Divine Orb', unit: 1, unitLabel: 'each' },
  { key: 'exalted', name: 'Exalted Orb', unit: 100, unitLabel: 'per 100' },
];

export function seriesFor(history, orb) {
  return (history.points || [])
    .filter((pt) => Number.isFinite(pt[orb.key]))
    .map((pt) => ({ t: Date.parse(pt.t), p: pt[orb.key] * orb.unit }))
    .sort((a, b) => a.t - b.t);
}

export function money(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  return '$' + (v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(v >= 0.1 ? 2 : 3));
}

export function pct(v, digits = 0) {
  if (v == null || !Number.isFinite(v)) return '—';
  const n = v * 100;
  const s = Math.abs(n) < 0.05 ? '0' : Math.abs(n).toFixed(Math.abs(n) < 10 ? Math.max(digits, 1) : digits);
  return (n > 0.05 ? '+' : n < -0.05 ? '−' : '') + s + '%';
}
