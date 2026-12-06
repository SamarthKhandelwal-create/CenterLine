import { and, asc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { timesheetRow, timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { csvResponse, toCsv } from '@/lib/csv';
import type { Candidate } from '@/lib/timesheets/classify';
import type { ExtractedRow } from '@/lib/timesheets/extract';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Every sheet entry the system could not pin to a KSIS score card: students not in
 * KSIS, and rows waiting on a person (ambiguous name, unreadable value, or a score
 * card that disagreed). Instructor only. `?uploadId=` limits it to one scan.
 */
export async function GET(request: Request) {
  const { centre } = await requireInstructor();
  const params = new URL(request.url).searchParams;
  const uploadId = params.get('uploadId');
  // Two separate lists, never mixed: rows that need the instructor, and students not in KSIS.
  const kind = params.get('kind') === 'not-in-ksis' ? 'not-in-ksis' : 'needs-you';

  const rows = await db
    .select({ row: timesheetRow, classDate: timesheetUpload.classDate, fileName: timesheetUpload.fileName })
    .from(timesheetRow)
    .innerJoin(timesheetUpload, eq(timesheetUpload.id, timesheetRow.uploadId))
    .where(
      and(
        eq(timesheetRow.centreId, centre.id),
        eq(timesheetRow.status, kind === 'not-in-ksis' ? 'unmatched' : 'needs_review'),
        uploadId ? eq(timesheetRow.uploadId, uploadId) : undefined,
      ),
    )
    .orderBy(asc(timesheetUpload.classDate), asc(timesheetRow.page), asc(timesheetRow.line));

  const csv = toCsv([
    ['Class date', 'Scan', 'Page', 'Line', 'Name as written', 'Matched student', 'Subject', 'Level-sheet', 'Time', 'Marks', 'Problem', 'Why', 'Possible students', 'Comment'],
    ...rows.map(({ row, classDate, fileName }) => {
      const raw = row.raw as ExtractedRow;
      return [
        classDate,
        fileName,
        row.page,
        row.line,
        text(raw.name),
        row.studentName ?? '',
        row.subject ?? raw.subject,
        text(row.levelSheet ?? raw.levelSheet),
        text(row.time ?? raw.time),
        text(row.allPerfect ? 'one line (all perfect)' : (row.marks ?? raw.marks)),
        row.status === 'unmatched' ? 'Not in KSIS' : 'Needs review',
        (row.issues as string[]).join('; '),
        (row.candidates as Candidate[]).map((c) => `${c.name} (${c.subject} ${c.level})`).join('; '),
        text(raw.comment),
      ];
    }),
  ]);
  return csvResponse(`timesheet-${kind}-${uploadId ? 'scan' : 'all'}-${new Date().toISOString().slice(0, 10)}.csv`, csv);
}

/**
 * Handwriting can start with = + - @, which a spreadsheet would run as a formula
 * ("--89" opens as 89). A leading apostrophe makes Excel and Sheets show it as text.
 */
function text(v: string | null | undefined): string {
  const s = v ?? '';
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}
