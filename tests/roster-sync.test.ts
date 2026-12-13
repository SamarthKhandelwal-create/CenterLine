import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { and, eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { ensureSchedules, nextDue, nextMonth, onHoldNames, runOne, syncCentre } from '@/lib/import/sheet-sync';
import { createTestDb, makeCentre, type TestDb } from './helpers/db';

/** The owner's sheet layout (Student_time_fee): names, Math/Read flags, Class, days. */
const HEADER = ['S. No.', 'Student Last ', 'Student Name', 'Math', 'Read', 'Class', 'Mon', 'Thu', 'Sat', 'Mon', 'Thu', 'Sat'];
function sheet(rows: string[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Student_time_fee'], HEADER, ...rows]), 'Student_time_fee');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const grid = (rows: string[][]) => [HEADER, ...rows];

describe('U: enrolled, not in KSIS', () => {
  it('lists students whose every subject is U, not those with U in one and Y in the other', () => {
    expect(
      onHoldNames(
        grid([
          ['1', 'Gueddari', 'Ali Gueddari', 'U', 'U', 'EL'],
          ['2', 'Stone', 'Ava Stone', 'U', '', 'M'],
          ['3', 'Rao', 'Arun Rao', 'U', 'Y', 'M'],
          ['4', 'Cho', 'Mina Cho', 'Y', 'Y', 'M'],
          ['5', 'Patel', 'Aarush Patel', '', '', 'D'],
        ]),
      ),
    ).toEqual(['Ali Gueddari', 'Ava Stone']);
  });
});

describe("the sheet's own meanings", () => {
  it('reads N as Y, and Class D as inactive', async () => {
    const { applySheetMeanings } = await import('@/lib/import/sheet-sync');
    const out = applySheetMeanings(grid([['1', 'Pilon', 'Gwen Pilon', 'N', 'N', 'EL'], ['2', 'Barger', 'Owen Barger', '', '', 'D'], ['3', 'Smith', 'Ana Smith', 'Y', '', 'd']]));
    expect(out[0]!.at(-1)).toBe('Status');
    expect(out[1]!.slice(3, 5)).toEqual(['Y', 'Y']);
    expect(out[1]![HEADER.length]).toBe('active');
    expect(out[2]![HEADER.length]).toBe('inactive');
    expect(out[3]![HEADER.length]).toBe('inactive');
  });
});

describe('monthly schedule', () => {
  it('moves to the same day next month, clamping to the month end', () => {
    expect(nextMonth(new Date('2026-12-13T19:50:00Z')).toISOString()).toBe('2027-01-13T19:50:00.000Z');
    expect(nextMonth(new Date('2027-01-31T21:00:00Z')).toISOString()).toBe('2027-02-28T21:00:00.000Z');
  });
  it('after a late run, skips straight to the next future date', () => {
    expect(nextDue(new Date('2026-12-13T19:50:00Z'), new Date('2027-02-20T21:00:00Z')).toISOString()).toBe('2027-03-13T19:50:00.000Z');
    expect(nextDue(new Date('2026-12-13T19:50:00Z'), new Date('2026-12-13T21:00:00Z')).toISOString()).toBe('2027-01-13T19:50:00.000Z');
  });
});

let db: TestDb;
let cleanup: () => Promise<void>;
let centreId: string;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  (globalThis as { __centerlineDb?: unknown }).__centerlineDb = db;
  centreId = (await makeCentre(db, { name: 'Kumon of Mason West' })).id;
});
afterAll(async () => {
  delete (globalThis as { __centerlineDb?: unknown }).__centerlineDb;
  await cleanup();
});

describe('syncing a centre from its sheet', () => {
  const first = [
    ['1', 'Gueddari', 'Ali Gueddari', 'U', 'U', 'EL', '1', '', '', '5:00 PM', '', ''],
    ['2', 'Cho', 'Mina Cho', 'Y', 'Y', 'M', '1', '1', '', '4:30 PM', '4:30 PM', ''],
    ['3', 'Rao', 'Arun Rao', 'Y', '', 'M', '', '1', '', '', '6:00 PM', ''],
  ];

  it('previews without writing, then imports, and lists the U student as not in KSIS', async () => {
    const preview = await syncCentre(centreId, sheet(first), false);
    expect(preview.counts.new).toBe(3);
    expect(preview.notInKsis.added).toEqual(['Ali Gueddari']);
    expect(await db.select().from(schema.student).where(eq(schema.student.centreId, centreId))).toHaveLength(0);

    const done = await syncCentre(centreId, sheet(first), true);
    expect(done.commit?.created).toBe(3);
    const students = await db.select().from(schema.student).where(eq(schema.student.centreId, centreId));
    expect(students.map((s) => s.firstName).sort()).toEqual(['Ali', 'Arun', 'Mina']);
    const listed = await db.select().from(schema.ksisAlias).where(and(eq(schema.ksisAlias.centreId, centreId), eq(schema.ksisAlias.studentGuid, '')));
    expect(listed.map((a) => a.studentName)).toEqual(['Ali Gueddari']);
  });

  it('is idempotent, and takes a student off the list once they are no longer U', async () => {
    const again = await syncCentre(centreId, sheet(first), true);
    expect(again.counts).toMatchObject({ new: 0, updated: 0, unchanged: 3 });
    expect(again.notInKsis.added).toEqual([]);

    const nowInKsis = first.map((r) => (r[2] === 'Ali Gueddari' ? [...r.slice(0, 3), 'Y', 'Y', ...r.slice(5)] : r));
    const r = await syncCentre(centreId, sheet(nowInKsis), true);
    expect(r.notInKsis.removed).toEqual(['Ali Gueddari']);
    expect(await db.select().from(schema.ksisAlias).where(and(eq(schema.ksisAlias.centreId, centreId), eq(schema.ksisAlias.studentGuid, '')))).toHaveLength(0);
  });

  it('never takes off a Not in KSIS entry the instructor typed', async () => {
    await db.insert(schema.ksisAlias).values({ centreId, written: '~trial kid', studentGuid: '', studentName: 'Trial Kid', createdBy: 'Instructor' });
    await syncCentre(centreId, sheet(first), true);
    const names = (await db.select().from(schema.ksisAlias).where(and(eq(schema.ksisAlias.centreId, centreId), eq(schema.ksisAlias.studentGuid, '')))).map((a) => a.studentName);
    expect(names).toContain('Trial Kid');
  });

  it('does not add a discontinued student it never had, and sets an existing one inactive', async () => {
    const withD = [...first, ['4', 'Barger', 'Owen Barger', '', '', 'D']];
    const r = await syncCentre(centreId, sheet(withD), true);
    expect(r.skippedDiscontinued).toBe(1);
    expect((await db.select().from(schema.student).where(and(eq(schema.student.centreId, centreId), eq(schema.student.firstName, 'Owen'))))).toHaveLength(0);
    const minaGone = first.map((row) => (row[2] === 'Mina Cho' ? [...row.slice(0, 5), 'D', ...row.slice(6)] : row));
    await syncCentre(centreId, sheet(minaGone), true);
    const [mina] = await db.select().from(schema.student).where(and(eq(schema.student.centreId, centreId), eq(schema.student.firstName, 'Mina')));
    expect(mina!.status).toBe('inactive');
    await syncCentre(centreId, sheet(first), true);
    const [back] = await db.select().from(schema.student).where(and(eq(schema.student.centreId, centreId), eq(schema.student.firstName, 'Mina')));
    expect(back!.status).toBe('active');
  });

  it('lists nobody as not in KSIS whose Class is D', () => {
    expect(onHoldNames([[...HEADER, 'Status'], ['1', 'X', 'Ali Gueddari', 'U', 'U', 'D', '', '', '', '', '', '', 'inactive']])).toEqual([]);
  });

  it('refuses a sheet that matches hardly anyone at a centre with a roster', async () => {
    const other = (await makeCentre(db, { name: 'Other' })).id;
    const ours = Array.from({ length: 25 }, (_, i) => [String(i + 1), `Last${i}`, `Kid${i} Last${i}`, 'Y', '', 'M']);
    await syncCentre(other, sheet(ours), true);
    const strangers = Array.from({ length: 25 }, (_, i) => [String(i + 1), `Else${i}`, `Someone${i} Else${i}`, 'Y', '', 'M']);
    await expect(syncCentre(other, sheet(strangers), true)).rejects.toThrow(/another centre's list or the wrong tab/);
  });

  it('records a run and moves the next one a month on; a failure is kept and retried', async () => {
    await ensureSchedules(new Date('2026-12-13T19:50:00Z'));
    const now = new Date('2026-12-13T19:55:00Z');
    const ok = await runOne(centreId, { file: sheet(first), now });
    expect('error' in ok).toBe(false);
    const [s] = await db.select().from(schema.rosterSync).where(eq(schema.rosterSync.centreId, centreId));
    expect(s!.lastStatus).toBe('ok');
    expect(s!.nextRunAt.toISOString()).toBe('2027-01-13T19:50:00.000Z');

    const bad = await runOne(centreId, { file: Buffer.from('not a spreadsheet'), now });
    expect('error' in bad).toBe(true);
    const [after] = await db.select().from(schema.rosterSync).where(eq(schema.rosterSync.centreId, centreId));
    expect(after!.lastStatus).toBe('failed');
    expect(after!.nextRunAt.toISOString()).toBe('2027-01-13T19:50:00.000Z');
  });
});
