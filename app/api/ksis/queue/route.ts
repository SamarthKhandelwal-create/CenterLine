import { NextResponse } from 'next/server';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { buildQueue } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Rows ready for KSIS (already in the planner's terms) and grades waiting to be undone. */
export async function GET(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const centreId = params.get('centreId');
  if (!centreId) return NextResponse.json({ error: 'centreId is required' }, { status: 400 });
  // Only a bot that says it can add a time and comment on their own gets those items.
  return NextResponse.json(await buildQueue(centreId, params.get('extras') === '1'));
}
