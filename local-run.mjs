// Runs the price check and the exchange scan on this PC and pushes the results
// to GitHub, so the shared pages update. Windows Task Scheduler calls it every hour (see README).
//
//   node local-run.mjs
//
// It writes one line per run to local-run.log. The GitHub sign-in is read from
// the gh CLI at run time (the fruitmob account); nothing secret is stored here.
// An optional .env file next to this script can hold DISCORD_WEBHOOK_URL=...

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./', import.meta.url));
const LOG = root + 'local-run.log';
const GH_USER = 'fruitmob';
const BOT = ['-c', 'user.name=orb-watch-bot', '-c', 'user.email=orb-watch-bot@noreply.invalid'];

function run(cmd, args, env = process.env, timeout = 120000) {
  return execFileSync(cmd, args, {
    cwd: root, env, timeout, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function ok(cmd, args) {
  try { run(cmd, args); return true; } catch { return false; }
}

function log(line) {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  appendFileSync(LOG, `${stamp}  ${line}\n`);
  const lines = readFileSync(LOG, 'utf8').split('\n');
  if (lines.length > 600) writeFileSync(LOG, lines.slice(-400).join('\n'));
}

function firstLine(err) {
  const text = String(err.stderr || err.message || err).trim();
  return text.split('\n').filter(Boolean).pop() || 'unknown error';
}

// Optional settings file, never committed.
function envWithDotfile() {
  const env = { ...process.env };
  const file = root + '.env';
  if (!existsSync(file)) return env;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const m = raw.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

// Push as fruitmob without touching whichever gh account is active.
function push() {
  const token = run('gh', ['auth', 'token', '--user', GH_USER]);
  const env = {
    ...process.env,
    ORB_WATCH_TOKEN: token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: `!f() { echo username=${GH_USER}; echo password=$ORB_WATCH_TOKEN; }; f`,
  };
  run('git', ['push', 'origin', 'HEAD:main'], env);
}

const steps = [];
let failed = false;

try {
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') throw new Error(`on branch ${branch}, not main`);

  // Pick up anything pushed from elsewhere. A failure here is not fatal.
  if (!ok('git', ['pull', '--ff-only', '--quiet', 'origin', 'main'])) steps.push('pull skipped');

  try {
    const out = run(process.execPath, ['scrape.mjs'], envWithDotfile());
    steps.push(out.split('\n').filter(Boolean).pop() || 'checked');
  } catch (err) {
    failed = true;
    steps.push(`price check failed: ${firstLine(err)}`);
  }

  // The exchange scan is a separate job: a failure there is logged but does not
  // stop the price point from being pushed.
  try {
    const out = run(process.execPath, ['scan.mjs'], envWithDotfile(), 300000);
    steps.push(out.split('\n').filter(Boolean).pop() || 'scanned');
  } catch (err) {
    steps.push(`scan failed: ${firstLine(err)}`);
  }

  run('git', ['add', 'data']);
  if (!ok('git', ['diff', '--cached', '--quiet'])) {
    const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
    run('git', [...BOT, 'commit', '--quiet', '-m', `Price check ${when} UTC`]);
  }

  // Covers this run's commit and any left over from a run with no connection.
  const ahead = Number(run('git', ['rev-list', '--count', 'origin/main..HEAD']));
  if (ahead > 0) {
    try { push(); steps.push(`pushed ${ahead}`); }
    catch (err) { failed = true; steps.push(`push failed: ${firstLine(err)}`); }
  }
} catch (err) {
  failed = true;
  steps.push(firstLine(err));
}

log(`${failed ? 'FAIL' : 'ok  '}  ${steps.join(' | ')}`);
process.exit(failed ? 1 : 0);
