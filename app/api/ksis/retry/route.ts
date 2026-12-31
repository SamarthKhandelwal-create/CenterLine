import { NextResponse } from 'next/server';
import { z } from 'zod';
import { count, eq } from 'drizzle-orm';
import { db } from '@/db';
import { ksisStudent } from '@/db/schema';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { retryKsisHeldRows } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({ centreId: z.uuid() });

/**
 * The bot asking for the held rows to be judged again, now that it has entered what it
 * could. Entering a row teaches CenterLine its page's real date, which is what most
 * held rows were waiting on — so a second look turns a good number of them into work
 * the bot can finish in the same session, without anybody pressing the button.
 */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  // Only rows whose page date has moved since KSIS refused them: see retryKsisHeldRows.
  const rowIds = await retryKsisHeldRows(parsed.data.centreId, 'KSIS bot', { onlyIfDateChanged: true });
  // A centre whose KSIS student list has never been read still needs a window: reading
  // that list is what makes its rows ready in the first place.
  const [known] = await db.select({ n: count() }).from(ksisStudent).where(eq(ksisStudent.centreId, parsed.data.centreId));
  return NextResponse.json({ queued: rowIds.length, rowIds, rosterKnown: !!known?.n });
}
