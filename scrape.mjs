// Reads the Divine Orb and Exalted Orb list prices off timesaver.gg's PoE 2
// page, appends them to data/history.json, and (if a Discord webhook is set)
// posts when something worth knowing happens.
//
//   node scrape.mjs            record a price point
//   node scrape.mjs --dry-run  print what it would record, write nothing

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { analyze, seriesFor, ORBS, money, pct, DAY } from './signals.mjs';

const DRY = process.argv.includes('--dry-run');
const root = new URL('./', import.meta.url);
const HISTORY = new URL('data/history.json', root);
const STATE = new URL('data/state.json', root);

async function readJson(url, fallback) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { return fallback; }
}

// --- reading the page -------------------------------------------------------

// The page is a Next.js app: product data rides along in
// self.__next_f.push([1,"..."]) chunks. Stitch them back together.
function flightText(html) {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let out = '', m;
  while ((m = re.exec(html))) {
    try { out += JSON.parse('"' + m[1] + '"'); } catch { /* skip a bad chunk */ }
  }
  return out;
}

// Pull the {...} object that contains `"id":"<id>"` and has a seasonPrice.
function objectWithId(text, id) {
  const needle = `"id":"${id}"`;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) return null;
    from = at + needle.length;
    // Walk back to the opening brace of the object holding this key.
    let depth = 0, start = -1;
    for (let i = at; i >= 0 && at - i < 20000; i--) {
      const c = text[i];
      if (c === '}') depth++;
      else if (c === '{') { if (depth === 0) { start = i; break; } depth--; }
    }
    if (start < 0) continue;
    // Walk forward to its matching close, skipping over strings.
    let d = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < text.length && i - start < 60000; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') d++;
      else if (c === '}') { d--; if (d === 0) { end = i; break; } }
    }
    if (end < 0) continue;
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      if (Number.isFinite(obj.seasonPrice)) return obj;
    } catch { /* not the object we want; keep looking */ }
  }
}

// Fallback: the visible "Divine Orb … $2.12 each" / "Exalted Orb … $4.60 per 100".
function visiblePrice(html, name) {
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, '|').replace(/\|[\s|]*/g, '|');
  const re = new RegExp('\\|' + name + '\\|(?:[^|]{0,90}\\|)?\\$([0-9.,]+)\\|(each|per ([0-9,]+))\\|');
  const m = re.exec(text);
  if (!m) return null;
  const price = Number(m[1].replace(/,/g, ''));
  const per = m[3] ? Number(m[3].replace(/,/g, '')) : 1;
  return price > 0 && per > 0 ? price / per : null;
}

function leagueName(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '|').replace(/\|[\s|]*/g, '|');
  const m = /\|([^|]{3,60}) prices\|All \d+ currencies/.exec(text) || /Path of Exile 2 · \|([^|]{3,60})\|/.exec(text);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&#x27;/g, "'").trim() : null;
}

async function fetchPrices(source) {
  const res = await fetch(source, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; poe2-orb-watch; hourly personal price check)', accept: 'text/html' },
  });
  if (!res.ok) throw new Error(`${source} answered ${res.status}`);
  const html = await res.text();
  const flight = flightText(html);

  const out = { league: leagueName(html) };
  for (const [key, id, name] of [['divine', 'divine_orb', 'Divine Orb'], ['exalted', 'exalted_orb', 'Exalted Orb']]) {
    const obj = flight ? objectWithId(flight, id) : null;
    const embedded = obj?.seasonPrice;
    const shown = visiblePrice(html, name);
    const price = Number.isFinite(embedded) && embedded > 0 ? embedded : shown;
    if (!Number.isFinite(price) || price <= 0) throw new Error(`Could not read the ${name} price — the page layout may have changed.`);
    out[key] = price;
    out[key + 'From'] = Number.isFinite(embedded) && embedded > 0 ? 'embedded data' : 'visible price';
  }
  return out;
}

// --- writing history --------------------------------------------------------

function stringifyHistory(h) {
  const head = { ...h }; delete head.points;
  const lines = h.points.map((p) => '    ' + JSON.stringify(p));
  return JSON.stringify(head, null, 2).replace(/\n}$/, ',\n  "points": [\n' + lines.join(',\n') + '\n  ]\n}\n');
}

function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

// --- alerts -----------------------------------------------------------------

function alertsFor(history, state, config, nowMs) {
  const out = [];
  for (const orb of ORBS) {
    const series = seriesFor(history, orb);
    if (series.length < 2) continue;
    const target = config.targets?.[orb.key] ?? null;
    const a = analyze(series, target);
    const prev = series[series.length - 2];
    const mem = (state[orb.key] ||= {});
    const price = `${money(a.now.p)} ${orb.unitLabel}`;

    if (target && a.now.p <= target && prev.p > target) {
      out.push(`🎯 **${orb.name}** hit your target: ${price} (target ${money(target)}).`);
    }
    if (a.state === 'flat' && mem.state && mem.state !== 'flat') {
      out.push(`✅ **${orb.name}** has leveled off at ${price} — it has moved less than 2% a day for 3 days. Waiting longer isn't saving much right now.`);
    }
    const dropPct = config.dropAlertPct ?? 0.1;
    if (a.d24 !== null && a.d24 <= -dropPct && nowMs - (mem.lastDropAlert || 0) >= DAY) {
      out.push(`📉 **${orb.name}** is down ${pct(-a.d24).replace("+", "")} in 24 hours, now ${price}.`);
      mem.lastDropAlert = nowMs;
    }
    mem.state = a.state;
  }
  return out;
}

async function postDiscord(lines, config) {
  const hook = process.env.DISCORD_WEBHOOK_URL;
  if (!hook) { console.log('No DISCORD_WEBHOOK_URL set — alerts not sent:\n' + lines.join('\n')); return; }
  const content = lines.join('\n') + (config.pageUrl ? `\n${config.pageUrl}` : '');
  const res = await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  if (!res.ok) console.error(`Discord answered ${res.status}`);
}

// --- main -------------------------------------------------------------------

const config = await readJson(new URL('config.json', root), {});
const source = config.source || 'https://timesaver.gg/poe-2';
const got = await fetchPrices(source);
const now = new Date();

let history = await readJson(HISTORY, null) || { source, league: got.league, points: [] };
const state = await readJson(STATE, {});
const alerts = [];

// A new league restarts the economy: shelve the old series and start clean.
if (got.league && history.league && got.league !== history.league && history.points.length) {
  alerts.push(`🆕 New league on the store: **${got.league}**. Price history restarted.`);
  if (!DRY) await writeFile(new URL(`data/history-${slug(history.league)}.json`, root), stringifyHistory(history));
  history = { source, league: got.league, points: [] };
  for (const k of Object.keys(state)) delete state[k];
}
history.source = source;
if (got.league) history.league = got.league;

const point = { t: now.toISOString().replace(/\.\d+Z$/, 'Z'), divine: got.divine, exalted: got.exalted };
history.points.push(point);
alerts.push(...alertsFor(history, state, config, now.getTime()));

console.log(`${history.league || 'unknown league'} — Divine ${money(got.divine)} each (${got.divineFrom}), Exalted ${money(got.exalted * 100)} per 100 (${got.exaltedFrom})`);

if (DRY) {
  console.log('Dry run — nothing written.', point);
  if (alerts.length) console.log('Would alert:\n' + alerts.join('\n'));
} else {
  await mkdir(new URL('data/', root), { recursive: true });
  await writeFile(HISTORY, stringifyHistory(history));
  await writeFile(STATE, JSON.stringify(state, null, 2) + '\n');
  if (alerts.length) await postDiscord(alerts, config);
  console.log(`Recorded point ${history.points.length}.`);
}
