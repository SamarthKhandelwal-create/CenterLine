import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { asDb, createTestDb, makeCentre, makeStudent, type TestDb } from './helpers/db';
import { centre as centreT, student as studentT } from '@/db/schema';
import { expectedMinutesFor } from '@/lib/students/expected-minutes';
import { applySubjectTimes } from '@/lib/students/subject-times';
import { analyzeImport } from '@/lib/import/analyze';
import { commitImport } from '@/lib/import/commit';

function csv(rows: string[][]): Buffer {
  return Buffer.from(
    rows
      .map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(','))
      .join('\n'),
    'utf8',
  );
}

/** A centre that runs a shorter double session: 30 for one subject, 45 for two. */
const SHORT_DOUBLE = { oneSubjectMinutes: 30, twoSubjectMinutes: 45 };

describe('the time for a subject count', () => {
  it('defaults to 30 a subject', () => {
    expect(expectedMinutesFor(['Math'])).toBe(30);
    expect(expectedMinutesFor(['Math', 'Reading'])).toBe(60);
    expect(expectedMinutesFor([])).toBe(30);
  });

  it('follows the centre’s figures', () => {
    expect(expectedMinutesFor(['Math'], SHORT_DOUBLE)).toBe(30);
    expect(expectedMinutesFor(['Math', 'Reading'], SHORT_DOUBLE)).toBe(45);
    // A third subject adds what the second did.
    expect(expectedMinutesFor(['Math', 'Reading', 'English'], SHORT_DOUBLE)).toBe(60);
  });
});

describe('applying a centre’s times to every student', () => {
  let db: TestDb;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterAll(() => cleanup());

  const minutesOf = async (id: string) =>
    (await db.select().from(studentT).where(eq(studentT.id, id)))[0]!.expectedMinutes;

  it('re-times students by subject count, overrides included, and agrees with expectedMinutesFor', async () => {
    const centre = await makeCentre(db);
    const single = await makeStudent(db, centre.id, { subjects: ['Math'], expectedMinutes: 30 });
    const dual = await makeStudent(db, centre.id, { subjects: ['Math', 'Reading'], expectedMinutes: 60 });
    const handSet = await makeStudent(db, centre.id, { subjects: ['Math'], expectedMinutes: 60 });
    const none = await makeStudent(db, centre.id, { subjects: [], expectedMinutes: 20 });
    const triple = await makeStudent(db, centre.id, {
      subjects: ['Math', 'Reading', 'English'],
      expectedMinutes: 90,
    });

    const changed = await applySubjectTimes(centre.id, SHORT_DOUBLE, asDb(db));

    expect(await minutesOf(single.id)).toBe(30);
    expect(await minutesOf(dual.id)).toBe(45);
    expect(await minutesOf(handSet.id)).toBe(30);
    expect(await minutesOf(none.id)).toBe(30);
    // The SQL and the TypeScript must never disagree on a student.
    for (const s of [single, dual, handSet, none, triple]) {
      expect(await minutesOf(s.id)).toBe(expectedMinutesFor(s.subjects ?? [], SHORT_DOUBLE));
    }
    expect(changed).toBe(4);

    const [saved] = await db.select().from(centreT).where(eq(centreT.id, centre.id));
    expect(saved).toMatchObject(SHORT_DOUBLE);

    // Applying the same figures again changes nobody.
    expect(await applySubjectTimes(centre.id, SHORT_DOUBLE, asDb(db))).toBe(0);
  });

  it('leaves other centres alone', async () => {
    const mine = await makeCentre(db);
    const theirs = await makeCentre(db, { name: 'Other' });
    const other = await makeStudent(db, theirs.id, { subjects: ['Math', 'Reading'], expectedMinutes: 60 });

    await applySubjectTimes(mine.id, SHORT_DOUBLE, asDb(db));

    expect(await minutesOf(other.id)).toBe(60);
  });
});

describe('importing a roster at a centre with its own times', () => {
  let db: TestDb;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterAll(() => cleanup());

  const minutesByName = async (centreId: string) =>
    Object.fromEntries(
      (await db.select().from(studentT).where(eq(studentT.centreId, centreId))).map((s) => [
        s.firstName,
        s.expectedMinutes,
      ]),
    );

  it('gives new students the centre’s time for their subject count', async () => {
    const centre = await makeCentre(db, SHORT_DOUBLE);
    const file = csv([
      ['Student ID', 'Student Name', 'Program'],
      ['K-1', 'Okafor, Zara', 'Math'],
      ['K-1', 'Okafor, Zara', 'Reading'],
      ['K-2', 'Lee, Ben', 'Math'],
    ]);

    await commitImport({ centreId: centre.id, plan: await analyzeImport(centre.id, file, asDb(db)) }, asDb(db));

    expect(await minutesByName(centre.id)).toEqual({ Zara: 45, Ben: 30 });
  });

  it('keeps a time set by hand when the same roster is imported again', async () => {
    const centre = await makeCentre(db);
    const file = csv([
      ['Student ID', 'Student Name', 'Program'],
      ['K-1', 'Okafor, Zara', 'Math'],
      ['K-1', 'Okafor, Zara', 'Reading'],
    ]);
    await commitImport({ centreId: centre.id, plan: await analyzeImport(centre.id, file, asDb(db)) }, asDb(db));
    await db.update(studentT).set({ expectedMinutes: 45 }).where(eq(studentT.centreId, centre.id));

    const again = await analyzeImport(centre.id, file, asDb(db));
    expect(again.counts).toMatchObject({ updated: 0, unchanged: 1 });
    await commitImport({ centreId: centre.id, plan: again }, asDb(db));

    expect(await minutesByName(centre.id)).toEqual({ Zara: 45 });
  });

  it('re-times a student whose subjects changed, from the centre’s figures', async () => {
    const centre = await makeCentre(db, SHORT_DOUBLE);
    await makeStudent(db, centre.id, { firstName: 'Ben', lastInitial: 'L', subjects: ['Math'], expectedMinutes: 30 });
    const file = csv([
      ['Student Name', 'Program'],
      ['Lee, Ben', 'Math'],
      ['Lee, Ben', 'Reading'],
    ]);

    const plan = await analyzeImport(centre.id, file, asDb(db));
    expect(plan.items[0]!.changes.find((c) => c.field === 'Expected minutes')).toMatchObject({
      from: '30',
      to: '45',
    });
    await commitImport({ centreId: centre.id, plan }, asDb(db));

    expect(await minutesByName(centre.id)).toEqual({ Ben: 45 });
  });
});
