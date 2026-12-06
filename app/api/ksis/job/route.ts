import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { botReport } from '@/lib/ksis/jobs';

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
  return NextResponse.json(res);
}
