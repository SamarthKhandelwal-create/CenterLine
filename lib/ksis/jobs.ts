import 'server-only';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { ksisJob } from '@/db/schema';
import type { KsisJob } from '@/db/schema';

/**
 * KSIS sessions, started from the Time sheets page. A session is the KSIS bot running
 * on this computer in its own browser window: the instructor signs in to KSIS there
 * (once — its window keeps KSIS's sign-in until KSIS ends it), the bot refreshes the student list, works
 * through the ready rows, then keeps watching for rows the instructor finishes
 * reviewing until the window is closed, Stop is pressed, or it has been idle a while.
 */

const LIVE = ['starting', 'waiting_login', 'working', 'watching'];
/** A session that has not reported for this long has died (window killed, Mac slept). */
const HEARTBEAT_MS = 90_000;
const MAX_LOG = 200;

export function isLive(job: Pick<KsisJob, 'status' | 'heartbeatAt'>): boolean {
  return LIVE.includes(job.status) && Date.now() - job.heartbeatAt.getTime() < HEARTBEAT_MS;
}

export async function currentJob(centreId: string): Promise<KsisJob | null> {
  const [job] = await db.select().from(ksisJob).where(eq(ksisJob.centreId, centreId)).orderBy(desc(ksisJob.createdAt)).limit(1);
  if (job && LIVE.includes(job.status) && !isLive(job)) {
    const [dead] = await db
      .update(ksisJob)
      .set({ status: 'failed', message: 'The KSIS window stopped responding (closed, or the computer slept).', endedAt: new Date() })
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
  if (others.some((j) => j.centreId !== centreId && isLive(j))) {
    throw new Error('A KSIS session for the other centre is open. Stop it there first.');
  }
  if (!process.env.KSIS_BOT_SECRET) throw new Error('KSIS_BOT_SECRET is not set in .env.local.');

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
