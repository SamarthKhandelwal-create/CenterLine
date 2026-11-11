import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import { db as defaultDb, type Db } from '@/db';
import { centre as centreT, student as studentT } from '@/db/schema';
import type { SubjectTimes } from './expected-minutes';

/**
 * Saves a centre's time by subject count and re-times every one of its students to it.
 * Returns how many students' allowances actually changed.
 *
 * Every student, overrides included: the instructor is told how many will change
 * before pressing the button, and an "apply to all" that quietly skipped some would be
 * the surprise. Everything that reads the allowance — the floor timers, the kiosk's
 * early check-out and re-entry rules — reads `student.expected_minutes`, so this one
 * write is the whole change.
 */
export async function applySubjectTimes(
  centreId: string,
  times: SubjectTimes,
  db: Db = defaultDb,
): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.update(centreT).set(times).where(eq(centreT.id, centreId));

    // The SQL twin of expectedMinutesFor; tests/subject-times.test.ts holds them together.
    const subjectCount = sql`GREATEST(1, COALESCE(cardinality(${studentT.subjects}), 0))`;
    const perExtra = Math.max(0, times.twoSubjectMinutes - times.oneSubjectMinutes);
    const target = sql`CASE WHEN ${subjectCount} = 1 THEN ${times.oneSubjectMinutes}::int
      ELSE ${times.twoSubjectMinutes}::int + ${perExtra}::int * (${subjectCount} - 2) END`;

    const updated = await tx
      .update(studentT)
      .set({ expectedMinutes: target })
      .where(and(eq(studentT.centreId, centreId), sql`${studentT.expectedMinutes} <> ${target}`))
      .returning({ id: studentT.id });
    return updated.length;
  });
}
