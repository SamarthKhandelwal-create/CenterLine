/**
 * Estimating a page's date when its Date box cannot be trusted (blank, scribbled over,
 * or a date that cannot be this scan's class day). Pure, so it is tested on its own.
 *
 * Two kinds of evidence, used in this order by the caller:
 *   comments  dates instructors write in the Comments column ("did 11/3"), read with the page;
 *   KSIS      the days KSIS planned each row's exact packet, learned by the KSIS check.
 * Neither is trusted alone from one row: a guess needs several rows that agree.
 */

const DAY = 86_400_000;
/** A guessed page date is at most this long before the upload. */
export const MAX_GUESS_DAYS_BACK = 120;
/** Rows whose evidence falls within this many days of each other count as agreeing. */
const CLUSTER_DAYS = 7;

const at =(d: string) => Date.parse(`${d}T12:00:00Z`);

/** Every m/d (or m/d/yy) in a comment, as a date no later than the upload and not too old. */
export function datesInComment(comment: string | null | undefined, uploadedOn: string): string[] {
  if (!comment) return [];
  const year = Number(uploadedOn.slice(0, 4));
  const out: string[] = [];
  for (const m of comment.matchAll(/(?<![\d/])(\d{1,2})\s*[/.-]\s*(\d{1,2})(?:\s*[/.-]\s*(\d{2,4}))?(?![\d/])/g)) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    let y = m[3] ? Number(m[3]) : year;
    if (y < 100) y += 2000;
    let d = `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    // "12/8" written in early January is last December.
    if (!m[3] && d > uploadedOn) d = `${y - 1}${d.slice(4)}`;
    const back = (at(uploadedOn) - at(d)) / DAY;
    if (back >= -1 && back <= MAX_GUESS_DAYS_BACK) out.push(d);
  }
  return out;
}

export type Guess = { date: string; agree: number; of: number };

/**
 * The day most of the evidence points at: the largest group of dates within a week of each
 * other, if it holds at least `min` of them and at least half; its most common date (the
 * latest, on a tie).
 */
export function cluster(dates: string[], min = 3): Guess | null {
  const sorted = [...dates].sort();
  if (sorted.length < min) return null;
  let best: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const group = sorted.filter((d) => at(d) >= at(sorted[i]!) && at(d) - at(sorted[i]!) <= CLUSTER_DAYS * DAY);
    if (group.length > best.length) best = group;
  }
  if (best.length < min || best.length * 2 < sorted.length) return null;
  const count = new Map<string, number>();
  for (const d of best) count.set(d, (count.get(d) ?? 0) + 1);
  const date = [...count.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0]![0];
  return { date, agree: best.length, of: sorted.length };
}

/** A page's date from its rows' comments: at least two rows that agree. */
export function guessFromComments(comments: (string | null | undefined)[], uploadedOn: string): Guess | null {
  // One vote per row, even if a comment holds several dates.
  const votes = comments.map((c) => datesInComment(c, uploadedOn)[0]).filter((d): d is string => !!d);
  return cluster(votes, 2);
}

/** A page's date from where KSIS planned its rows' packets: at least three rows that agree. */
export function guessFromKsis(evidence: string[]): Guess | null {
  return cluster(evidence, 3);
}

/** Days between two ISO dates, ignoring sign. */
export function daysApart(a: string, b: string): number {
  return Math.abs(at(a) - at(b)) / DAY;
}
