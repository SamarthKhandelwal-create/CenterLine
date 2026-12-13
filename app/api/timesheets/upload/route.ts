import { NextResponse, after } from 'next/server';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { centresFor } from '@/lib/auth/centre-access';
import { localDateString } from '@/lib/time/centre-time';
import { timesheetModel } from '@/lib/timesheets/extract';
import { appendPdfFile, readPdf, savePdf, startPdf } from '@/lib/timesheets/pdf-store';
import { assistFromComments, parseWrittenDate, processUpload, type RoutedPages } from '@/lib/timesheets/service';
import { autoEnter, requestOrigin } from '@/lib/ksis/auto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Pages are read in parallel; a day's scan takes about as long as its slowest page. */
export const maxDuration = 300;

const MAX_BYTES = 60 * 1024 * 1024;

/**
 * A scan arrives in one of two ways:
 *   - one form post with the file (small scans), or
 *   - in parts, because the hosted site refuses request bodies over 4.5 MB:
 *     ?step=begin (JSON: fileName, classDate, size) → { id }
 *     ?step=part&id=…&i=0,1,2… (body: the next 3 MB of the file, in order)
 *     ?step=finish&id=…  → reads the scan, exactly like the one-post way.
 * Parts are a multiple of 3 bytes, so their base64 strings join into the file's.
 */
export async function POST(request: Request) {
  const { centre, user } = await requireInstructor();
  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not set on the server.' }, { status: 503 });
  }
  const url = new URL(request.url);
  const step = url.searchParams.get('step');

  if (step === 'begin') {
    const body = (await request.json().catch(() => ({}))) as { fileName?: string; classDate?: string; size?: number };
    if (!body.fileName || !body.size) return NextResponse.json({ error: 'Choose the scanned time sheet PDF.' }, { status: 400 });
    if (body.size > MAX_BYTES) return NextResponse.json({ error: 'That PDF is larger than 60 MB.' }, { status: 400 });
    const uploadId = randomUUID();
    const classDate = /^\d{4}-\d{2}-\d{2}$/.test(body.classDate ?? '') ? body.classDate! : localDateString(new Date(), centre.timezone);
    await db.insert(timesheetUpload).values({
      id: uploadId,
      centreId: centre.id,
      uploadedBy: user.id,
      fileName: body.fileName,
      pdf: startPdf(uploadId),
      classDate,
      model: timesheetModel(),
      status: 'uploading',
      // Whether the instructor chose the date, for finish to know (kept in the error slot until then).
      error: body.classDate ? 'date-given' : null,
    });
    return NextResponse.json({ id: uploadId });
  }

  if (step === 'part') {
    const id = url.searchParams.get('id') ?? '';
    const [u] = await db
      .select({ pdf: sql<string>`left(${timesheetUpload.pdf}, 64)`, status: timesheetUpload.status })
      .from(timesheetUpload)
      .where(and(eq(timesheetUpload.id, id), eq(timesheetUpload.centreId, centre.id)));
    if (!u || u.status !== 'uploading') return NextResponse.json({ error: 'That upload is not open.' }, { status: 400 });
    const bytes = Buffer.from(await request.arrayBuffer());
    if (u.pdf.startsWith('file:')) appendPdfFile(u.pdf, bytes);
    else await db.update(timesheetUpload).set({ pdf: sql`${timesheetUpload.pdf} || ${bytes.toString('base64')}` }).where(eq(timesheetUpload.id, id));
    return NextResponse.json({ ok: true });
  }

  let uploadId: string;
  let givenDate: boolean;
  if (step === 'finish') {
    uploadId = url.searchParams.get('id') ?? '';
    const [u] = await db.select().from(timesheetUpload).where(and(eq(timesheetUpload.id, uploadId), eq(timesheetUpload.centreId, centre.id)));
    if (!u || u.status !== 'uploading') return NextResponse.json({ error: 'That upload is not open.' }, { status: 400 });
    if (readPdf(u.pdf).subarray(0, 5).toString() !== '%PDF-') {
      await db.update(timesheetUpload).set({ status: 'failed', error: 'That file is not a PDF.' }).where(eq(timesheetUpload.id, uploadId));
      return NextResponse.json({ error: 'That file is not a PDF.' }, { status: 400 });
    }
    givenDate = u.error === 'date-given';
    await db.update(timesheetUpload).set({ status: 'reading', error: null }).where(eq(timesheetUpload.id, uploadId));
  } else {
    const form = await request.formData().catch(() => null);
    const file = form?.get('file');
    if (!(file instanceof File) || file.size === 0) return NextResponse.json({ error: 'Choose the scanned time sheet PDF.' }, { status: 400 });
    if (file.size > MAX_BYTES) return NextResponse.json({ error: 'That PDF is larger than 60 MB.' }, { status: 400 });
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.subarray(0, 5).toString() !== '%PDF-') return NextResponse.json({ error: 'That file is not a PDF.' }, { status: 400 });
    const date = String(form?.get('classDate') ?? '');
    givenDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
    uploadId = randomUUID();
    await db.insert(timesheetUpload).values({
      id: uploadId,
      centreId: centre.id,
      uploadedBy: user.id,
      fileName: file.name,
      pdf: savePdf(uploadId, bytes),
      classDate: givenDate ? date : localDateString(new Date(), centre.timezone),
      model: timesheetModel(),
    });
  }

  // Someone who works in two centres may scan both centres' sheets together; each page
  // goes to the centre named at its top. Only centres this account has are offered.
  const centres = (await centresFor(user)).map((c) => ({ id: c.id, name: c.name }));
  let routed: RoutedPages[] = [];
  try {
    ({ routed } = await processUpload(uploadId, { centres }));
  } catch (err) {
    await db.update(timesheetUpload).set({ status: 'failed', error: (err as Error).message }).where(eq(timesheetUpload.id, uploadId));
    return NextResponse.json({ id: uploadId, error: (err as Error).message }, { status: 500 });
  }

  // No date chosen: take the one written on the sheets, if the pages agree on one.
  if (!givenDate) {
    const [done] = await db
      .select({ datesWritten: timesheetUpload.datesWritten, classDate: timesheetUpload.classDate })
      .from(timesheetUpload)
      .where(eq(timesheetUpload.id, uploadId));
    const year = Number((done?.classDate ?? '2000').slice(0, 4));
    const dates = new Set(((done?.datesWritten as string[]) ?? []).map((d) => parseWrittenDate(d, year)).filter(Boolean));
    if (dates.size === 1) {
      // The other centre's share of the scan has the same date.
      for (const id of [uploadId, ...routed.map((r) => r.uploadId)]) {
        await db.update(timesheetUpload).set({ classDate: [...dates][0]! }).where(eq(timesheetUpload.id, id));
      }
    }
  }
  // Straight into KSIS: no check step, no button. Each centre that received pages has its
  // own KSIS session; only one runs at a time, and the next starts when it finishes.
  const touched = [centre, ...routed.map((r) => ({ id: r.centreId, name: r.centreName }))];
  for (const c of touched) await autoEnter(c, user.name);
  // Held rows whose sheet has a comment get one look at it, after the answer is sent:
  // it can never slow down or fail the upload. Rows it makes ready go into KSIS too.
  const origin = await requestOrigin();
  after(async () => {
    for (const c of touched) {
      if ((await assistFromComments(c.id)) > 0) await autoEnter(c, user.name, origin);
    }
  });
  return NextResponse.json({ id: uploadId });
}
