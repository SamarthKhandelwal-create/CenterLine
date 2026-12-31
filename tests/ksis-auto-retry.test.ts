import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { retryKsisHeldRows } from '@/lib/timesheets/service';
import { createTestDb, makeCentre, type TestDb } from './helpers/db';

/**
 * The second look a session takes at its held rows when its queue drains.
 *
 * KSIS has already refused these rows once. The only thing that can change its answer is
 * the page's date, learned from the rows that did go in — so the automatic pass skips a
 * row still sitting on the date it was judged against. Without that it frees every held
 * row again and walks the same cards for nothing: a real run did 144 rows and entered
 * none. The button a person presses is unconditional, because there the reason to look
 * again is usually a rule that has changed.
 */
let db: TestDb;
let cleanup: () => Promise<void>;
let centreId: string;
let uploadId: string;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  (globalThis as { __centerlineDb?: unknown }).__centerlineDb = db;
  centreId = (await makeCentre(db, { name: 'Kumon of Mason West' })).id;
  const [u] = await db
    .insert(schema.timesheetUpload)
    .values({ centreId, fileName: 'scan.pdf', pdf: 'x', classDate: '2026-12-22', model: 'test' })
    .returning();
  uploadId = u!.id;
  // A row can only become enterable if the student is on the centre's KSIS list.
  await db.insert(schema.ksisStudent).values({
    centreId,
    studentGuid: 'g-ved',
    studentId: '1',
    name: 'Patel Ved',
    subjects: [{ subject: 'M', classId: 'class-1', level: 'C', currentNo: 141 }],
  });
});

afterAll(async () => {
  delete (globalThis as { __centerlineDb?: unknown }).__centerlineDb;
  await cleanup();
});

let line = 0;

/** A row KSIS looked at on `judgedOn` and sent back, whose page now reads `classDate`. */
async function heldRow(judgedOn: string | null, classDate: string) {
  line++;
  const [row] = await db
    .insert(schema.timesheetRow)
    .values({
      uploadId,
      centreId,
      page: 1,
      line,
      raw: {
        line,
        name: 'Patel Ved',
        subject: 'M',
        levelSheet: 'C 141',
        levelSheetCorrected: false,
        time: '10',
        marks: '90',
        marksIsSingleLine: false,
        comment: '',
        nameStruckThrough: false,
        unclear: [],
      },
      levelSheet: 'C 141',
      marks: '90',
      classDate,
      status: 'needs_review',
      studentGuid: 'g-ved',
      classId: 'class-1',
      studentName: 'Patel Ved',
      subject: 'M',
      issues: ['KSIS has nothing planned on that day'],
      warnings: [],
      candidates: [],
      shortlist: [],
      ksisPlan: { kind: 'review', reason: 'KSIS has nothing planned on that day', plannedFor: judgedOn },
    })
    .returning();
  return row!;
}

describe('the second look a session takes on its own', () => {
  it('leaves a row whose page date has not moved since KSIS refused it', async () => {
    const row = await heldRow('2026-12-22', '2026-12-22');
    const freed = await retryKsisHeldRows(centreId, 'KSIS bot', { onlyIfDateChanged: true });
    expect(freed).not.toContain(row.id);
    const [after] = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.id, row.id));
    expect(after?.status).toBe('needs_review');
  });

  it('takes another look once the page date has moved', async () => {
    // What re-dating a page from KSIS does: the row is now on a different day.
    const row = await heldRow('2026-12-22', '2026-11-03');
    const freed = await retryKsisHeldRows(centreId, 'KSIS bot', { onlyIfDateChanged: true });
    expect(freed).toContain(row.id);
  });

  it('takes another look at a row held before dates were recorded', async () => {
    const row = await heldRow(null, '2026-12-22');
    const freed = await retryKsisHeldRows(centreId, 'KSIS bot', { onlyIfDateChanged: true });
    expect(freed).toContain(row.id);
  });

  it('the button a person presses looks at it regardless', async () => {
    const row = await heldRow('2026-12-22', '2026-12-22');
    const freed = await retryKsisHeldRows(centreId, 'Sonam');
    expect(freed).toContain(row.id);
  });
});
