import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { recordBotResult, type BotResult } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Cell = z.object({ col: z.number().int().min(1).max(10), before: z.string().nullable(), after: z.string() });
const Body = z.object({
  centreId: z.uuid(),
  rowId: z.uuid(),
  mode: z.enum(['check', 'enter']),
  confirmed: z.object({ studentGuid: z.string(), classId: z.string(), studentName: z.string() }).optional(),
  resolution: z.enum(['not_in_ksis', 'practice', 'discontinued']).optional(),
  plan: z.object({ kind: z.enum(['write', 'already_entered', 'review']) }).passthrough(),
  change: z.object({ cardRow: z.number().int(), cardDate: z.string(), cells: z.array(Cell).min(1), backup: z.unknown() }).optional(),
  error: z.string().optional(),
});

/** What the bot found, or did, on the score card for one row. */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  const { centreId, ...result } = parsed.data;
  const res = await recordBotResult(centreId, result as unknown as BotResult);
  return NextResponse.json(res, { status: res.ok ? 200 : 409 });
}
