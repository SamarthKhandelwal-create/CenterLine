import { parseMinutes } from './notation';

/**
 * The two things on a time-sheet row besides the grades: the Time (minutes) and the
 * assistant's Comments. Both go on the same KSIS score card day row as the grades, in
 * its Time cell and Comments cell, under the same rule as grades: KSIS wins. A cell
 * that already holds something is never changed.
 *
 * They are extras: a time that cannot be read, or a comment KSIS already has, is noted
 * on the row and skipped. It never holds the row back or stops the grades going in.
 *
 * Pure: tested without a browser or a database.
 */

/** Longest comment put into KSIS. Longer ones are cut at a word and end in "...". */
export const MAX_COMMENT = 120;
/** "NT" / "N/T": the assistant's way of writing "no time". Skipped like a blank. */
const NO_TIME = /^n\s*\/?\s*t\.?$/i;
/** A Time above this is a misreading (a class is about an hour), not minutes. */
const MAX_MINUTES = 240;

export type SheetExtras = { time: number | null; comment: string | null; notes: string[] };

/**
 * What the sheet says, as KSIS should get it. `edited` is a time the instructor typed
 * (timesheet_row.time), which beats both readings. A time is written only when it is
 * clear: one reading that names it as unclear, or two readings that disagree, means it
 * is left out (noted on the row, never held).
 */
export function sheetExtras(args: {
  edited?: string | null;
  time: string | null | undefined;
  comment: string | null | undefined;
  unclear?: string[];
  /** The second, independent reading of the same row, if there is one. */
  second?: { time?: string | null } | null;
}): SheetExtras {
  const notes: string[] = [];
  let time: number | null = null;
  if (args.edited != null && args.edited.trim() !== '') {
    const m = parseMinutes(args.edited);
    if (m != null && Number.isInteger(m) && m > 0 && m <= MAX_MINUTES) time = m;
    else if (m != null) notes.push(`Time "${args.edited}" is not a number of minutes, so it was not entered`);
  } else {
    const m = NO_TIME.test((args.time ?? '').trim()) ? null : parseMinutes(args.time);
    if (m == null) {
      // Blank, "-" or "NT" (no time): nothing to enter.
    } else if ((args.unclear ?? []).includes('time')) {
      notes.push(`Time read as "${args.time}" but marked unclear, so it was not entered`);
    } else if (!Number.isInteger(m) || m <= 0 || m > MAX_MINUTES) {
      notes.push(`Time "${args.time}" does not look like minutes, so it was not entered`);
    } else if (args.second && parseMinutes(args.second.time) !== m) {
      notes.push(`The two readings of the time differ ("${args.time}" and "${args.second.time ?? ''}"), so it was not entered`);
    } else time = m;
  }
  return { time, comment: cleanComment(args.comment), notes };
}

/** One line, no leading "=" (the grid would treat it as a formula), at most MAX_COMMENT long. */
export function cleanComment(text: string | null | undefined): string | null {
  let s = (text ?? '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[=+@]+\s*/, '');
  if (!s) return null;
  if (s.length > MAX_COMMENT) {
    const cut = s.slice(0, MAX_COMMENT - 3);
    const atWord = cut.lastIndexOf(' ');
    s = `${(atWord > MAX_COMMENT / 2 ? cut.slice(0, atWord) : cut).trimEnd()}...`;
  }
  return s;
}

export type ExtrasPlan = {
  /** Minutes to type into the Time cell, when it is empty (KSIS shows 0). */
  time?: number;
  /** Text to type into the Comments cell, when it is empty. */
  comment?: string;
  /** Why something on the sheet was not entered. Shown on the row; never a hold. */
  warnings: string[];
};

/** What to type into one day row's Time and Comments cells, given what KSIS shows there now. */
export function planExtras(
  target: { date: string; time?: number | null; comment?: string | null },
  want: { time: number | null; comment: string | null },
): ExtrasPlan {
  const plan: ExtrasPlan = { warnings: [] };
  const day = fmt(target.date);
  if (want.time != null) {
    const have = target.time ?? 0;
    if (have === 0) plan.time = want.time;
    else if (have !== want.time) plan.warnings.push(`KSIS already had ${have} min for ${day}; kept KSIS's time (the sheet says ${want.time})`);
  }
  if (want.comment) {
    const have = (target.comment ?? '').trim();
    if (!have) plan.comment = want.comment;
    else if (have !== want.comment) plan.warnings.push(`KSIS already had a comment for ${day} ("${have.slice(0, 60)}"); the sheet's comment was not added`);
  }
  return plan;
}

export function hasExtras(p: { time?: number; comment?: string }): boolean {
  return p.time !== undefined || p.comment !== undefined;
}

/**
 * What became of a row's time and comment, kept on the row (timesheet_row.ksis_extras)
 * so a row is never done twice. done: KSIS now has them, or already had something;
 * failed: KSIS would not take them (noted, grades unaffected).
 */
export type ExtrasRecord = {
  status: 'done' | 'failed';
  date: string;
  wrote: { time?: number; comment?: string };
  notes: string[];
  at: string;
};

function fmt(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${Number(m)}/${Number(d)}`;
}
