/**
 * The KSIS helper: runs on the centre computer (Mac or Windows) and opens the KSIS
 * window whenever CenterLine — the hosted site — asks for a session. Nothing else on
 * this computer is needed: CenterLine reads the scans; the helper only drives KSIS.
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/ksis-helper.ts
 *
 * Needs, in .env.local next to package.json:
 *   APP_URL=https://<the CenterLine address>
 *   KSIS_BOT_SECRET=<the same secret as on the hosted site>
 *
 * The install scripts in scripts/helper/ put a "CenterLine KSIS helper" shortcut on the
 * Desktop that starts it, so nobody has to open a terminal. One helper per computer
 * (a second copy sees .ksis-helper.lock and exits); it runs one KSIS session at a time.
 *
 * A session that ends within seconds has crashed (usually a broken install). After a
 * few in a row the helper says so plainly and pauses, instead of picking up one waiting
 * session after another and crashing on each.
 */
import '../db/load-env';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

const APP = (process.env.APP_URL || '').replace(/\/$/, '');
const SECRET = process.env.KSIS_BOT_SECRET ?? '';
const NAME = (process.env.KSIS_HELPER_NAME || hostname()).slice(0, 80);
/**
 * The centres this computer's KSIS sign-in can open, comma separated, as CenterLine
 * names them. Other centres share the site, and their work cannot be done from here:
 * without this the helper picks up a session it can only fail. Unset claims anything.
 */
const CENTRES = (process.env.KSIS_CENTRES || '')
  .split(',')
  .map((c) => c.trim())
  .filter(Boolean);
const POLL_MS = 5000;
const root = process.cwd();
const logDir = join(root, '.ksis-backups', 'logs');
const lock = join(root, '.ksis-helper.lock');
/** A session shorter than this crashed. */
const CRASH_MS = 20_000;
const CRASHES_BEFORE_PAUSE = 3;
const PAUSE_MS = 10 * 60_000;

function log(line: string) {
  console.log(`${new Date().toISOString()}  ${line}`);
}

/** A running helper touches its lock this often; a lock older than LOCK_STALE_MS is left over. */
const LOCK_TOUCH_MS = 30_000;
const LOCK_STALE_MS = 2 * 60_000;
/** A CenterLine request that has not answered by then is dropped and tried again. */
const REQUEST_TIMEOUT_MS = 30_000;

function alreadyRunning(): boolean {
  if (!existsSync(lock)) return false;
  // A lock nobody has touched for a while is left over from a helper that was closed or
  // crashed, even if Windows has since given its process number to another program.
  if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) return false;
  const pid = Number(readFileSync(lock, 'utf8'));
  try {
    process.kill(pid, 0);
    return pid !== process.pid;
  } catch {
    return false;
  }
}

async function claim(): Promise<{ id: string; centreId: string; centreName: string; mode: string } | null> {
  const res = await fetch(`${APP}/api/ksis/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ helper: NAME, centres: CENTRES }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 401) throw new Error('CenterLine refused the KSIS_BOT_SECRET in .env.local — it must match the one on the site.');
  if (!res.ok) throw new Error(`CenterLine answered ${res.status}`);
  return ((await res.json()) as { job: { id: string; centreId: string; centreName: string; mode: string } | null }).job;
}

function runBot(job: { id: string; centreId: string; centreName: string }): Promise<number> {
  mkdirSync(logDir, { recursive: true });
  const out = openSync(join(logDir, `${job.id}.log`), 'a');
  const child = spawn(process.execPath, [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(root, 'scripts', 'ksis-bot.ts'), job.id], {
    cwd: root,
    stdio: ['ignore', out, out],
    env: { ...process.env, APP_URL: APP, KSIS_CENTRE_ID: job.centreId, KSIS_CENTRE_NAME: job.centreName, KSIS_JOB_ID: job.id },
  });
  return new Promise((resolve) => {
    // A bot that cannot even start (node or tsx missing) is a failed session, not the
    // end of the helper.
    child.on('error', (err) => {
      log(`Could not start the KSIS bot: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

/** The last non-empty line a session wrote to its log, for the helper's own window. */
function lastLine(jobId: string): string {
  try {
    const lines = readFileSync(join(logDir, `${jobId}.log`), 'utf8').split(/\r?\n/).filter((l) => l.trim());
    return lines.at(-1)?.slice(0, 300) ?? '(nothing)';
  } catch {
    return '(no log)';
  }
}

async function main() {
  if (!APP || !SECRET) {
    log('Set APP_URL and KSIS_BOT_SECRET in .env.local, then start the helper again.');
    process.exit(1);
  }
  if (alreadyRunning()) {
    log('The KSIS helper is already running on this computer.');
    process.exit(0);
  }
  writeFileSync(lock, String(process.pid));
  const cleanup = () => rmSync(lock, { force: true });
  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {
    try {
      utimesSync(lock, new Date(), new Date());
    } catch {
      writeFileSync(lock, String(process.pid));
    }
  }, LOCK_TOUCH_MS).unref();
  log(`KSIS helper "${NAME}" watching ${APP}`);

  let lastError = '';
  let crashes = 0;
  for (;;) {
    try {
      const job = await claim();
      lastError = '';
      if (job) {
        log(`Opening KSIS for ${job.centreName} (session ${job.id})`);
        const started = Date.now();
        const code = await runBot(job);
        log(`KSIS session ${job.id} ended (exit ${code})`);
        if (Date.now() - started < CRASH_MS) {
          crashes++;
          log(`That session stopped after ${Math.round((Date.now() - started) / 1000)} s. Its last words: ${lastLine(job.id)}`);
          if (crashes >= CRASHES_BEFORE_PAUSE) {
            log(
              `The KSIS bot has stopped straight away ${crashes} times in a row, so something on this computer is wrong ` +
                `(see .ksis-backups/logs/${job.id}.log). Run the installer again (scripts/helper), then restart the helper. ` +
                `Pausing for ${PAUSE_MS / 60_000} minutes instead of starting more sessions.`,
            );
            crashes = 0;
            await new Promise((r) => setTimeout(r, PAUSE_MS));
          }
        } else crashes = 0;
        continue;
      }
    } catch (err) {
      const msg = (err as Error).message;
      if (msg !== lastError) log(`Cannot reach CenterLine: ${msg}`);
      lastError = msg;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

void main();
