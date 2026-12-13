import { NextResponse } from 'next/server';
import { isAuthorizedCron } from '@/lib/cron-auth';
import { runDueSyncs } from '@/lib/import/sheet-sync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Daily check: each centre's student list is pulled from its Google Drive spreadsheet
 * once a month (lib/import/sheet-sync.ts). On the days nothing is due it does nothing.
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const results = await runDueSyncs();
  return NextResponse.json({ ok: true, results });
}
