import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { recordUndoResult } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({ centreId: z.uuid(), changeId: z.uuid(), ok: z.boolean(), note: z.string() });

export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  await recordUndoResult(parsed.data.centreId, parsed.data.changeId, parsed.data.ok, parsed.data.note);
  return NextResponse.json({ ok: true });
}
