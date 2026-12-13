import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { recordExtrasResult } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({
  centreId: z.uuid(),
  rowId: z.uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(['done', 'failed']),
  wrote: z.object({ time: z.number().int().min(1).max(999).optional(), comment: z.string().max(200).optional() }),
  notes: z.array(z.string()),
});

/** The time-and-comment pass on a row already in KSIS: what was added, or why not. */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  const { centreId, ...result } = parsed.data;
  const res = await recordExtrasResult(centreId, result);
  return NextResponse.json(res, { status: res.ok ? 200 : 409 });
}
