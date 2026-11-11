/**
 * How long a student is expected to be in the centre, derived from how many subjects
 * they take. `student.expected_minutes` is a single integer, so a two-subject student
 * with genuinely different per-subject durations still cannot be represented — see
 * NOTES.md.
 *
 * This lived as a bare `30 *` in five places (import commit, import analyze, the two
 * student actions, the seed) and they could drift apart. One definition instead.
 */
export const MINUTES_PER_SUBJECT = 30;

/**
 * A centre's allowance by subject count. Kumon's own figure is 30 a subject, but a
 * centre may run a shorter double session — 45 minutes for two subjects rather than 60 —
 * so the figures live on the centre row and every default goes through them.
 */
export type SubjectTimes = { oneSubjectMinutes: number; twoSubjectMinutes: number };

export const DEFAULT_SUBJECT_TIMES: SubjectTimes = {
  oneSubjectMinutes: MINUTES_PER_SUBJECT,
  twoSubjectMinutes: MINUTES_PER_SUBJECT * 2,
};

/** The bounds the student form already enforces on a single allowance. */
export const MIN_EXPECTED_MINUTES = 5;
export const MAX_EXPECTED_MINUTES = 480;

/**
 * Never returns 0: a student with no recorded subject still gets one session.
 *
 * A third subject adds what the second one did, so a centre on 30/45 gives three
 * subjects 60. Nobody on the current rosters takes three; this only has to be sane.
 */
export function expectedMinutesFor(
  subjects: readonly string[],
  times: SubjectTimes = DEFAULT_SUBJECT_TIMES,
): number {
  const count = Math.max(1, subjects.length);
  if (count === 1) return times.oneSubjectMinutes;
  const perExtra = Math.max(0, times.twoSubjectMinutes - times.oneSubjectMinutes);
  return times.twoSubjectMinutes + perExtra * (count - 2);
}

/** Picks the two figures off a centre row, or anything shaped like one. */
export function subjectTimesOf(centre: SubjectTimes): SubjectTimes {
  return {
    oneSubjectMinutes: centre.oneSubjectMinutes,
    twoSubjectMinutes: centre.twoSubjectMinutes,
  };
}
