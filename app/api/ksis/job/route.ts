import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { eq, ne } from 'drizzle-orm';
import { db } from '@/db';
import { centre, ksisJob } from '@/db/schema';
import { autoEnter } from '@/lib/ksis/auto';
import { botReport, isCrash } from '@/lib/ksis/jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({
  centreId: z.uuid(),
  jobId: z.uuid(),
  status: z.enum(['waiting_login', 'working', 'watching', 'stopped', 'failed']).optional(),
  message: z.string().nullable().optional(),
  log: z.array(z.string()).optional(),
});

/** The bot's heartbeat. Answers with whether the instructor pressed Stop. */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  const { centreId, jobId, ...update } = parsed.data;
  const res = await botReport(jobId, centreId, update);
  if (!res) return NextResponse.json({ error: 'unknown job' }, { status: 404 });
  // One KSIS session at a time: when this centre's ends, the other centre gets its turn
  // if it has rows waiting (rows moved over from this centre's sheets, for instance).
  // A session that crashed within a minute is not handed on: the other centre's would
  // most likely crash the same way, and the two would hand a crash back and forth.
  const [ended] = update.status === 'failed' ? await db.select().from(ksisJob).where(eq(ksisJob.id, jobId)) : [];
  if (update.status === 'stopped' || (update.status === 'failed' && !(ended && isCrash(ended)))) {
    const others = await db.select({ id: centre.id, name: centre.name }).from(centre).where(ne(centre.id, centreId));
    for (const c of others) await autoEnter(c, 'CenterLine');
  }
  return NextResponse.json(res);
}
