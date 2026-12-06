import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { localDateString } from '@/lib/time/centre-time';
import { timesheetModel } from '@/lib/timesheets/extract';
import { parseWrittenDate, processUpload } from '@/lib/timesheets/service';
import { autoEnter } from '@/lib/ksis/auto';
import { savePdf } from '@/lib/timesheets/pdf-store';
import { randomUUID } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Pages are read in parallel; a day's scan takes about as long as its slowest page. */
export const maxDuration = 300;

const MAX_BYTES = 60 * 1024 * 1024;

export async function POST(request: Request) {
  const { centre, user } = await requireInstructor();
  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not set in .env.local.' }, { status: 503 });
  }
  const form = await request.formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return NextResponse.json({ error: 'Choose the scanned time sheet PDF.' }, { status: 400 });
  }
  if (file.size > MAX_BYTES) return NextResponse.json({ error: 'That PDF is larger than 60 MB.' }, { status: 400 });
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.subarray(0, 5).toString() !== '%PDF-') {
    return NextResponse.json({ error: 'That file is not a PDF.' }, { status: 400 });
  }

  const givenDate = String(form?.get('classDate') ?? '');
  const classDate = /^\d{4}-\d{2}-\d{2}$/.test(givenDate) ? givenDate : localDateString(new Date(), centre.timezone);

  const uploadId = randomUUID();
  const [upload] = await db
    .insert(timesheetUpload)
    .values({ id: uploadId, centreId: centre.id, uploadedBy: user.id, fileName: file.name, pdf: savePdf(uploadId, bytes), classDate, model: timesheetModel() })
    .returning({ id: timesheetUpload.id });
  if (!upload) throw new Error('Upload was not saved');

  try {
    await processUpload(upload.id);
  } catch (err) {
    await db.update(timesheetUpload).set({ status: 'failed', error: (err as Error).message }).where(eq(timesheetUpload.id, upload.id));
    return NextResponse.json({ id: upload.id, error: (err as Error).message }, { status: 500 });
  }

  // No date chosen: take the one written on the sheets, if the pages agree on one.
  if (!givenDate) {
    const [done] = await db.select({ datesWritten: timesheetUpload.datesWritten }).from(timesheetUpload).where(eq(timesheetUpload.id, upload.id));
    const year = Number(classDate.slice(0, 4));
    const dates = new Set(((done?.datesWritten as string[]) ?? []).map((d) => parseWrittenDate(d, year)).filter(Boolean));
    if (dates.size === 1) {
      await db.update(timesheetUpload).set({ classDate: [...dates][0]! }).where(eq(timesheetUpload.id, upload.id));
    }
  }
  // Straight into KSIS: no check step, no button.
  await autoEnter(centre, user.name);
  return NextResponse.json({ id: upload.id });
}
