import { NextResponse } from 'next/server';
import { and, count, eq } from 'drizzle-orm';
import { db } from '@/db';
import { ksisChange, timesheetRow } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { currentJob, isLive, requestStop, startSession } from '@/lib/ksis/jobs';
import { autoEnter } from '@/lib/ksis/auto';
import { retryKsisHeld } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The KSIS panel on /timesheets: what the session is doing, and Start / Stop. Instructor only. */
export async function GET() {
  const { centre } = await requireInstructor();
  const job = await currentJob(centre.id);
  const [ready] = await db.select({ n: count() }).from(timesheetRow).where(and(eq(timesheetRow.centreId, centre.id), eq(timesheetRow.status, 'ready')));
  const [undos] = await db.select({ n: count() }).from(ksisChange).where(and(eq(ksisChange.centreId, centre.id), eq(ksisChange.status, 'undo_requested')));
  return NextResponse.json({
    job: job && {
      id: job.id,
      mode: job.mode,
      status: job.status,
      live: isLive(job),
      message: job.message,
      log: (job.log as string[]).slice(-12),
      stopRequested: job.stopRequested,
      startedBy: job.startedBy,
    },
    ready: ready?.n ?? 0,
    undos: undos?.n ?? 0,
  });
}

export async function POST(request: Request) {
  const { centre, user } = await requireInstructor();
  const body = (await request.json().catch(() => ({}))) as { action?: string; mode?: string };
  try {
    if (body.action === 'stop') {
      await requestStop(centre.id);
      return NextResponse.json({ ok: true });
    }
    if (body.action === 'retry') {
      const queued = await retryKsisHeld(centre.id, user.name);
      await autoEnter(centre, user.name);
      return NextResponse.json({ ok: true, queued });
    }
    if (body.action === 'start' && (body.mode === 'check' || body.mode === 'enter')) {
      const origin = process.env.APP_URL || new URL(request.url).origin;
      const job = await startSession(centre.id, centre.name, user.name, body.mode, origin);
      return NextResponse.json({ ok: true, id: job.id });
    }
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 409 });
  }
}
