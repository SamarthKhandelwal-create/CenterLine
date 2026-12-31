import 'server-only';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { centre, ksisJob } from '@/db/schema';
import type { KsisJob } from '@/db/schema';

/**
 * KSIS sessions, started from the Time sheets page. A session is the KSIS bot running
 * on this computer in its own browser window: the instructor signs in to KSIS there
 * (once — its window keeps KSIS's sign-in until KSIS ends it), the bot refreshes the student list, works
 * through the ready rows, then keeps watching for rows the instructor finishes
 * reviewing until the window is closed, Stop is pressed, or it has been idle a while.
 */

const LIVE = ['requested', 'starting', 'waiting_login', 'working', 'watching'];

/**
 * Where the KSIS window runs. On this computer's own server the bot is started
 * directly. On the hosted site (Vercel) there is no screen to open a browser on, so a
 * session is only requested, and the KSIS helper on the centre computer (Mac or
 * Windows, scripts/ksis-helper.ts) claims it and opens the window there.
 */
export function usesHelper(): boolean {
  return !!process.env.VERCEL || process.env.KSIS_RUNNER === 'helper';
}
/** A session that has not reported for this long has died (window killed, Mac slept). */
const HEARTBEAT_MS = 90_000;
const MAX_LOG = 200;

/**
 * A session that failed within a minute of starting crashed (a broken install, the
 * helper's browser missing) rather than meeting a problem in KSIS. Starting another one
 * by itself would only crash again: sessions are not started automatically for a while
 * after one, and a crash is not handed on to the other centre.
 */
const CRASH_MS = 60_000;
const CRASH_COOLDOWN_MS = 10 * 60_000;

export function isCrash(job: Pick<KsisJob, 'status' | 'createdAt' | 'endedAt'>): boolean {
  return job.status === 'failed' && !!job.endedAt && job.endedAt.getTime() - job.createdAt.getTime() < CRASH_MS;
}

/** The centre's last session crashed only a few minutes ago. */
export function recentlyCrashed(job: Pick<KsisJob, 'status' | 'createdAt' | 'endedAt'> | null): boolean {
  return !!job && isCrash(job) && Date.now() - job.endedAt!.getTime() < CRASH_COOLDOWN_MS;
}

export function isLive(job: Pick<KsisJob, 'status' | 'heartbeatAt'>): boolean {
  return LIVE.includes(job.status) && Date.now() - job.heartbeatAt.getTime() < HEARTBEAT_MS;
}

export async function currentJob(centreId: string): Promise<KsisJob | null> {
  const [job] = await db.select().from(ksisJob).where(eq(ksisJob.centreId, centreId)).orderBy(desc(ksisJob.createdAt)).limit(1);
  if (job && LIVE.includes(job.status) && !isLive(job)) {
    const message =
      job.status === 'requested'
        ? 'No computer picked this up. Turn on the centre computer with the KSIS helper (and make sure it is awake), then press Enter into KSIS.'
        : 'The KSIS window stopped responding (closed, or the computer slept).';
    const [dead] = await db
      .update(ksisJob)
      .set({ status: 'failed', message, endedAt: new Date() })
      .where(eq(ksisJob.id, job.id))
      .returning();
    return dead ?? job;
  }
  return job ?? null;
}

export async function startSession(centreId: string, centreName: string, startedBy: string, mode: 'check' | 'enter', appUrl: string): Promise<KsisJob> {
  const existing = await currentJob(centreId);
  if (existing && isLive(existing)) throw new Error('A KSIS session is already open. Use it, or press Stop first.');
  // One KSIS session on this computer at a time, across centres: KSIS allows one
  // session per account, and a second would sign the first out.
  const others = await db.select().from(ksisJob).where(inArray(ksisJob.status, LIVE));
  const other = others.find((j) => j.centreId !== centreId && isLive(j));
  if (other) {
    // An idle session (only watching for new rows) gives way: it is asked to finish, and
    // when it ends this centre's session starts by itself (app/api/ksis/job).
    if (other.status === 'watching') {
      await requestStop(other.centreId);
      throw new Error("The other centre's KSIS session is finishing; this one starts by itself in a moment.");
    }
    throw new Error('A KSIS session for the other centre is working. This one starts by itself when it finishes.');
  }
  if (!process.env.KSIS_BOT_SECRET) throw new Error('KSIS_BOT_SECRET is not set in .env.local.');

  if (usesHelper()) {
    const [requested] = await db
      .insert(ksisJob)
      .values({ centreId, mode, startedBy, status: 'requested', message: 'Waiting for the KSIS helper on the centre computer…', log: [`Requested by ${startedBy}`] })
      .returning();
    if (!requested) throw new Error('Could not start a KSIS session');
    return requested;
  }

  const [job] = await db.insert(ksisJob).values({ centreId, mode, startedBy, log: [`Started by ${startedBy}`] }).returning();
  if (!job) throw new Error('Could not start a KSIS session');

  const cwd = process.cwd();
  const tsx = join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script = join(cwd, 'scripts', 'ksis-bot.ts');
  if (!existsSync(tsx) || !existsSync(script)) throw new Error('The KSIS bot is not installed on this computer.');
  const logDir = join(cwd, '.ksis-backups', 'logs');
  mkdirSync(logDir, { recursive: true });
  const out = openSync(join(logDir, `${job.id}.log`), 'a');

  const child = spawn(process.execPath, [tsx, script, job.id], {
    cwd,
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, APP_URL: appUrl, KSIS_CENTRE_ID: centreId, KSIS_CENTRE_NAME: centreName, KSIS_JOB_ID: job.id },
  });
  child.unref();
  return job;
}

export async function requestStop(centreId: string): Promise<void> {
  await db
    .update(ksisJob)
    .set({ stopRequested: true })
    .where(and(eq(ksisJob.centreId, centreId), inArray(ksisJob.status, LIVE)));
}

/**
 * The helper asks for work: hands over the oldest requested session (any centre) and
 * marks it started, so a second helper cannot take it too. Its heartbeat counts from now.
 */
export async function claimSession(
  helper: string,
  /**
   * The centres this helper's KSIS sign-in can actually open. A centre computer shares
   * the site with every other centre, and its KSIS account opens only its own: without
   * this it picks up another centre's work, carries it to a sign-in that cannot open
   * that centre, and the session fails on arrival. Empty or absent means no filter, so
   * an older helper keeps working as before.
   */
  centres?: string[],
): Promise<{ id: string; centreId: string; centreName: string; mode: string } | null> {
  const allowed = (centres ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
  const waiting = await db.select().from(ksisJob).where(eq(ksisJob.status, 'requested')).orderBy(ksisJob.createdAt);
  const names = new Map((await db.select({ id: centre.id, name: centre.name }).from(centre)).map((c) => [c.id, c.name]));
  for (const job of waiting) {
    if (!isLive(job)) {
      await currentJob(job.centreId);
      continue;
    }
    if (allowed.length && !allowed.includes((names.get(job.centreId) ?? '').toLowerCase())) continue;
    const [claimed] = await db
      .update(ksisJob)
      .set({ status: 'starting', message: `Opening KSIS on ${helper}…`, heartbeatAt: sql`now()`, log: [...(job.log as string[]), `Picked up by ${helper}`] })
      .where(and(eq(ksisJob.id, job.id), eq(ksisJob.status, 'requested')))
      .returning();
    if (!claimed) continue;
    const [c] = await db.select({ name: centre.name }).from(centre).where(eq(centre.id, claimed.centreId));
    return { id: claimed.id, centreId: claimed.centreId, centreName: c?.name ?? '', mode: claimed.mode };
  }
  return null;
}

/** The bot's heartbeat: status and log lines in, "should I stop?" out. */
export async function botReport(
  jobId: string,
  centreId: string,
  update: { status?: string; message?: string | null; log?: string[] },
): Promise<{ stopRequested: boolean; mode: string } | null> {
  const [job] = await db.select().from(ksisJob).where(and(eq(ksisJob.id, jobId), eq(ksisJob.centreId, centreId)));
  if (!job) return null;
  const log = [...(job.log as string[]), ...(update.log ?? []).map((l) => `${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}  ${l}`)].slice(-MAX_LOG);
  const ending = update.status === 'stopped' || update.status === 'failed';
  await db
    .update(ksisJob)
    .set({
      status: update.status ?? job.status,
      message: update.message !== undefined ? update.message : job.message,
      log,
      heartbeatAt: sql`now()`,
      endedAt: ending ? new Date() : job.endedAt,
    })
    .where(eq(ksisJob.id, jobId));
  return { stopRequested: job.stopRequested, mode: job.mode };
}
