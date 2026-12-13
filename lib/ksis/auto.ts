import 'server-only';
import { headers } from 'next/headers';
import { and, count, eq } from 'drizzle-orm';
import { db } from '@/db';
import { ksisChange, ksisStudent, timesheetRow } from '@/db/schema';
import { currentJob, isLive, recentlyCrashed, startSession } from './jobs';

/**
 * Rows go into KSIS on their own: whenever a scan has been read or a row fixed, and
 * there are ready rows but no KSIS session open, one is started. The KSIS sign-in is
 * remembered, so nobody has to press anything. Never throws — the page still works if
 * KSIS cannot start (for instance the other centre's session is open).
 */
export async function autoEnter(centre: { id: string; name: string }, startedBy: string, origin?: string): Promise<void> {
  try {
    if (!process.env.KSIS_BOT_SECRET) return;
    const [ready] = await db
      .select({ n: count() })
      .from(timesheetRow)
      .where(and(eq(timesheetRow.centreId, centre.id), eq(timesheetRow.status, 'ready')));
    // A centre with no KSIS student list yet also needs a session: it reads the list
    // first, which is what makes its rows ready at all.
    const [known] = await db.select({ n: count() }).from(ksisStudent).where(eq(ksisStudent.centreId, centre.id));
    // Undos waiting in KSIS history are work too.
    const [undos] = await db
      .select({ n: count() })
      .from(ksisChange)
      .where(and(eq(ksisChange.centreId, centre.id), eq(ksisChange.status, 'undo_requested')));
    if (!ready?.n && !undos?.n && known?.n) return;
    const job = await currentJob(centre.id);
    if (job && isLive(job)) return;
    // The last session crashed straight away: another would too. The instructor can
    // still press Enter into KSIS; the KSIS panel shows why the last one stopped.
    if (recentlyCrashed(job)) return;
    await startSession(centre.id, centre.name, startedBy, 'enter', origin ?? (await requestOrigin()));
  } catch {
    // Starting KSIS is a convenience here; the instructor can press Enter into KSIS.
  }
}

/** This site's address, for the bot to report back to. Read it before any after() callback, where headers() is not allowed. */
export async function requestOrigin(): Promise<string> {
  if (process.env.APP_URL) return process.env.APP_URL;
  const h = await headers();
  return `${h.get('x-forwarded-proto') ?? 'http'}://${h.get('host') ?? 'localhost:3000'}`;
}
