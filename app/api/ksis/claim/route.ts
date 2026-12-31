import { NextResponse } from 'next/server';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { claimSession } from '@/lib/ksis/jobs';
import { autoEnter } from '@/lib/ksis/auto';
import { db } from '@/db';
import { centre, ksisChange, timesheetRow } from '@/db/schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({ helper: z.string().min(1).max(80), centres: z.array(z.string().max(120)).max(20).optional() });

/**
 * Centres with work but nobody running it. A session is normally started by the thing
 * that creates the work — a scan read, a row fixed, another centre's session ending —
 * but each of those is a single moment, and it can fall while this centre's own session
 * is still live, when a session cannot start. Nothing comes back for those rows
 * afterwards, so they sit ready for ever. The helper asking for work is the one event
 * that keeps repeating, so it is also where the stall is noticed.
 */
async function centresWithWork(): Promise<string[]> {
  const ready = await db.selectDistinct({ id: timesheetRow.centreId }).from(timesheetRow).where(eq(timesheetRow.status, 'ready'));
  const undos = await db.selectDistinct({ id: ksisChange.centreId }).from(ksisChange).where(eq(ksisChange.status, 'undo_requested'));
  return [...new Set([...ready, ...undos].map((r) => r.id))];
}

/** The KSIS helper on a centre computer asking for a session to run. */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  const { helper, centres } = parsed.data;

  const job = await claimSession(helper, centres);
  if (job) return NextResponse.json({ job });

  const waiting = await centresWithWork();
  if (!waiting.length) return NextResponse.json({ job: null });

  const allowed = (centres ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
  const origin = process.env.APP_URL || new URL(request.url).origin;
  const named = await db.select({ id: centre.id, name: centre.name }).from(centre);
  for (const c of named) {
    if (!waiting.includes(c.id)) continue;
    if (allowed.length && !allowed.includes(c.name.trim().toLowerCase())) continue;
    // Checks for itself whether a session is already live, and never throws.
    await autoEnter(c, 'CenterLine', origin);
  }
  return NextResponse.json({ job: await claimSession(helper, centres) });
}
