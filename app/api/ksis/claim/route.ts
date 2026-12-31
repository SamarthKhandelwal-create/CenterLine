import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { claimSession } from '@/lib/ksis/jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({ helper: z.string().min(1).max(80), centres: z.array(z.string().max(120)).max(20).optional() });

/** The KSIS helper on a centre computer asking for a session to run. */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  return NextResponse.json({ job: await claimSession(parsed.data.helper, parsed.data.centres) });
}
