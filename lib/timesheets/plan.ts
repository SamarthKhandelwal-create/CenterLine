import { scoreColumn, type KsisScore, type LevelSheet, type ParsedMarks } from './notation';

/**
 * Which score cells to fill on one KSIS score card for one time-sheet row — or why not.
 *
 * KSIS already knows what each student was meant to do each day: every row of the
 * score card carries a planned level and sheet range (C 146–150 on the 17th). That
 * plan is the check on everything read off the paper. Scores are only written when
 * the sheet number on the paper agrees with a planned packet; anything else goes back
 * to the instructor with the reason and, where one exists, the obvious fix.
 *
 * This plans the ten score cells. The day row's Time and Comments cells are planned
 * separately (extras.ts) and never decide whether grades go in. Levels and the plan
 * itself are never touched.
 *
 * Pure: the bot reads the card, this decides, the bot clicks. Tested without a browser.
 */

export type CardRow = {
  /** 0-based row index in the score card sheet. */
  row: number;
  /** ISO date, YYYY-MM-DD. */
  date: string;
  /** 'C' class day, 'H' home day, '' no study (Sundays). */
  ch: string;
  level: string;
  from: number | null;
  to: number | null;
  /** Ten score cells, index 0 = column "1". Empty cells are null. */
  scores: (string | null)[];
  /** Minutes in the Time cell. KSIS shows an empty one as 0. */
  time?: number | null;
  /** The Comments cell, null when empty. */
  comment?: string | null;
};

export type EntryInput = {
  /** ISO date the sheet was filled in. */
  classDate: string;
  /** Every reading of the written level-sheet that is a real worksheet. */
  levelSheets: LevelSheet[];
  marks: ParsedMarks;
  /** Set by the instructor who accepted "enter it on the day it was planned for". */
  targetDate?: string | null;
  /**
   * Set by the bot after looking further back on the score card: the only packet on it
   * that holds the written sheet, for older work the usual window does not show.
   */
  foundDate?: string | null;
  /** Set by the instructor who confirmed the student did fewer sheets than planned. */
  allowPartial?: boolean;
  /**
   * The same student has another packet in this subject on the same scan. A packet
   * whose sheets are exactly another day's planned packet is then the student working
   * ahead (or catching up) in class, not a mistake, and goes on that day's row.
   */
  multiPacket?: boolean;
  /**
   * The marks as an independent second reading saw them. Where the two disagree, the
   * one that fits the packet KSIS planned is used; if both fit with different grades,
   * nothing is entered.
   */
  marksAlts?: ParsedMarks[];
  /**
   * Readings tried only when nothing above fits: two-digit groups between dashes read
   * as one sheet's percentage ("-97-79-"). Never used to contradict a reading that fits.
   */
  marksFallbacks?: ParsedMarks[];
  /**
   * The student is not certain (a misspelled name, or a level KSIS does not show), so
   * the score card itself must confirm it: the exact packet, planned on the sheet's
   * date or in the week before it, every sheet marked. No short packets.
   */
  strict?: boolean;
  /**
   * The student is certain but the written level is not theirs: accept the sheet number
   * alone when it is exactly the packet planned for the sheet's date (a misread level).
   */
  trustSheetNumber?: boolean;
  /** Days (YYYY-MM-DD) already filled by the bot from other rows (a packet repeated by plan). */
  usedDates?: string[];
};

export type CellWrite = { col: number; value: KsisScore };

export type EntryPlan =
  | {
      kind: 'write';
      row: number;
      date: string;
      level: string;
      from: number;
      to: number;
      cells: CellWrite[];
      warnings: string[];
      /**
       * More sheets were marked than this packet holds: the rest belong to the next
       * planned packet. The bot enters this packet, then CenterLine adds a row for the
       * rest (marks in the sheet notation), pinned to that packet's day.
       */
      remainder?: { levelSheet: string; date: string; marks: string };
    }
  | { kind: 'already_entered'; row: number; date: string; warnings: string[] }
  | {
      kind: 'review';
      reason: string;
      suggestedDate?: string;
      /** The row is short of the plan; the instructor may confirm it as written. */
      partial?: { marked: number; planned: number };
      /** The card does not cover the date: widen the score card's date range and try again. */
      offCard?: boolean;
      /** The card covers the date and nothing on it is this packet. */
      noMatch?: boolean;
      /**
       * Set by the bot: the day KSIS planned the one packet holding this sheet, found but
       * too far from the sheet's date to enter. Evidence for the page's real date.
       */
      seenOn?: string;
    };

/** How far from the sheet's date a packet may be planned and still be the one meant. */
const BACK_DAYS = 21;
/** Students may work up to two weeks ahead (the centre's rule). */
const AHEAD_DAYS = 14;
/** For a student who is not certain, only packets close to the sheet's date confirm who it is. */
const STRICT_BACK_DAYS = 7;
const STRICT_AHEAD_DAYS = 7;
/**
 * The exact packet (level and first sheet) planned with empty boxes is strong evidence
 * on its own: it is accepted this far from the sheet's date when it is the only one.
 * Covers misdated pages and packets done well ahead or late.
 */
const EXACT_DAYS = 60;
/** A misread sheet number (C 41 for C 141) is accepted only this close, and only when one packet fits. */
const MISREAD_DAYS = 14;

export function planEntry(card: CardRow[], input: EntryInput): EntryPlan {
  if (input.levelSheets.length === 0) return { kind: 'review', reason: 'No level and sheet number could be read' };
  const classDate = input.classDate;
  const used = new Set(input.usedDates ?? []);

  // Where on the card could this be? A planned packet that contains the written sheet
  // (students can start partway through a packet), at the written level — or, for a
  // misread level, the sheet number alone on the sheet's own date.
  type Option = { row: CardRow; start: number; how: 'date' | 'chosen' | 'found' | 'nearby' | 'level' | 'far' | 'misread' | 'letter'; dist: number; read?: string };
  const options: Option[] = [];
  const back = input.strict ? STRICT_BACK_DAYS : BACK_DAYS;
  const ahead = input.strict ? STRICT_AHEAD_DAYS : AHEAD_DAYS;
  const pinned = input.targetDate || (input.strict ? null : input.foundDate) || null;
  for (const r of card) {
    if (r.from == null || r.to == null || used.has(r.date)) continue;
    const d = days(classDate, r.date);
    if (pinned ? r.date !== pinned : d > ahead || -d > back) continue;
    for (const ls of input.levelSheets) {
      if (ls.level !== '' && ls.level !== r.level) continue;
      // An uncertain student must match the packet's first sheet exactly (or, on the
      // sheet's own date, a sheet inside it).
      const ok = input.strict ? ls.sheet === r.from || (d === 0 && ls.sheet > r.from && ls.sheet <= r.to) : ls.sheet >= r.from && ls.sheet <= r.to;
      if (!ok) continue;
      options.push({ row: r, start: ls.sheet, how: input.targetDate ? 'chosen' : pinned ? 'found' : d === 0 ? 'date' : 'nearby', dist: d });
      break;
    }
  }
  if (pinned && !input.targetDate && !options.length) return explainNoMatch(card, input);
  if (!options.length && input.trustSheetNumber && !input.targetDate) {
    for (const r of card) if (r.date === classDate && !used.has(r.date) && input.levelSheets.some((ls) => ls.sheet === r.from)) options.push({ row: r, start: r.from!, how: 'level', dist: 0 });
  }
  if (!options.length && !input.targetDate) options.push(...fallbackOptions(card, input, used));
  if (!options.length) return explainNoMatch(card, input);
  // The sheet's own date first, then the most recent past, then the near future;
  // a packet starting exactly at the written sheet before one it starts partway into.
  const rank = (o: Option) => (o.dist === 0 ? 0 : o.dist < 0 ? 1 : 2) * 1000 + Math.abs(o.dist) * 2 + (o.start === o.row.from ? 0 : 1);
  options.sort((a, b) => rank(a) - rank(b));

  let firstProblem: EntryPlan | null = null;
  let kept: { row: number; date: string; reason: string } | null = null;
  for (const { row: target, start, how } of options) {
    const date = target.date;
    const warnings: string[] = [];
    if (how === 'chosen' && date !== classDate) warnings.push(`Entered on ${fmt(date)}, the day the instructor chose, not ${fmt(classDate)}`);
    if (how === 'found') warnings.push(`Older work: ${target.level} ${target.from}–${target.to} is planned for ${fmt(date)}, the only packet on the score card with this sheet, so it goes on that row`);
    if (how === 'nearby') warnings.push(`${target.level} ${target.from}–${target.to} is planned for ${fmt(date)} (homework, or working ahead), so it goes on that row`);
    if (how === 'level') warnings.push(`The sheet's level did not match, but the sheet number is exactly ${target.level} ${target.from}, planned for this day`);
    if (how === 'far') warnings.push(`${target.level} ${target.from}–${target.to} is planned for ${fmt(date)}, ${Math.abs(days(classDate, date))} days from the sheet's date; it is the exact packet and its boxes were empty, so it goes there`);
    if (how === 'misread') warnings.push(`The sheet number was read as ${options[0]?.read ?? '?'}; the only nearby packet that fits is ${target.level} ${target.from}–${target.to} on ${fmt(date)}`);
    if (how === 'letter') warnings.push(`The level letter was read differently; ${target.level} ${target.from}–${target.to} on ${fmt(date)} is the only packet with that sheet number nearby`);
    if (start !== target.from) warnings.push(`Starts at sheet ${start}, partway through the ${target.from}–${target.to} packet`);

    // Sheets from the written one to the end of the packet. Fewer is normal — counts vary.
    const available = target.to! - start + 1;
    const primary = scoresFor(input.marks, available, target, start, date);
    const alts = (input.marksAlts ?? []).map((m) => scoresFor(m, available, target, start, date));
    let chosen: Fit | null = null;
    // A reading that spills past the packet is the weakest fit: another reading (or the
    // percentage reading) that fits the packet exactly wins over it.
    if (primary.kind === 'fit' && primary.overflow?.length) {
      const exact = [...alts, ...(input.marksFallbacks ?? []).map((m) => scoresFor(m, available, target, start, date))].find(
        (a): a is Fit => a.kind === 'fit' && !a.overflow?.length,
      );
      if (exact) chosen = { ...exact, warnings: [...exact.warnings, 'Used the reading of the marks that fits the planned packet exactly'] };
    }
    if (chosen) {
      // decided above
    } else if (primary.kind === 'fit') {
      const clash = alts.find((a): a is Fit => a.kind === 'fit' && a.scores.join() !== primary.scores.join());
      if (clash) {
        // Two readings that both fit: take the one that completes the packet (a missed
        // dash is the usual difference), else the main reading. Noted on the row.
        const fills = (f: Fit) => f.scores.length === available;
        const pick = fills(clash) && !fills(primary) ? clash : primary;
        chosen = {
          ...pick,
          warnings: [...pick.warnings, `The two readings differed (${primary.scores.join(' ')} vs ${clash.scores.join(' ')}); used ${pick === primary ? 'the main reading' : 'the one that completes the packet'}`],
        };
      } else chosen = primary;
    } else {
      const fitting = alts.filter((a): a is Fit => a.kind === 'fit');
      const fallbacks = (input.marksFallbacks ?? []).map((m) => scoresFor(m, available, target, start, date)).filter((a): a is Fit => a.kind === 'fit');
      if (fitting.length > 0 && new Set(fitting.map((f) => f.scores.join())).size === 1) {
        chosen = { ...fitting[0]!, warnings: [...fitting[0]!.warnings, 'Used the other reading of the marks, which fits the planned packet'] };
      } else if (!fitting.length && fallbacks.length > 0 && new Set(fallbacks.map((f) => f.scores.join())).size === 1) {
        chosen = { ...fallbacks[0]!, warnings: [...fallbacks[0]!.warnings, 'Read two-digit marks as one sheet\'s percentage, which fits the planned packet'] };
      } else {
        firstProblem ??= primary;
        continue;
      }
    }
    warnings.push(...chosen.warnings);

    // KSIS wins: a box that already holds a different grade is never changed.
    const cells: CellWrite[] = [];
    let conflict: string | null = null;
    for (let i = 0; i < chosen.scores.length; i++) {
      const col = scoreColumn(start + i);
      const want = chosen.scores[i]!;
      const existing = normaliseScore(target.scores[col - 1]);
      if (existing == null) cells.push({ col, value: want });
      else if (existing !== want) {
        conflict = `KSIS already had a different grade for ${fmt(date)} (sheet ${start + i}: KSIS ${existing}, paper ${want}); KSIS kept its grade`;
        break;
      }
    }
    if (conflict) {
      kept ??= { row: target.row, date, reason: conflict };
      continue;
    }
    if (cells.length === 0 && !chosen.overflow?.length) return { kind: 'already_entered', row: target.row, date, warnings };
    let remainder: { levelSheet: string; date: string; marks: string } | undefined;
    if (chosen.overflow?.length) {
      const next = nextPacket(card, target);
      if (!next) {
        firstProblem ??= { kind: 'review', reason: `${chosen.scores.length + chosen.overflow.length} sheets marked from sheet ${start}, but the packet KSIS planned for ${fmt(date)} ends at ${target.to}, and no next packet is planned` };
        continue;
      }
      remainder = { levelSheet: `${next.level}${next.from}`, date: next.date, marks: chosen.overflow.map(toNotation).join('') };
      warnings.push(`${chosen.overflow.length} more sheet${chosen.overflow.length === 1 ? '' : 's'} marked than this packet holds; ${chosen.overflow.length === 1 ? 'it goes' : 'they go'} on the next packet, ${next.level} ${next.from} on ${fmt(next.date)}`);
      if (cells.length === 0) return { kind: 'already_entered', row: target.row, date, warnings };
    }
    return { kind: 'write', row: target.row, date, level: target.level, from: target.from!, to: target.to!, cells, warnings, ...(remainder ? { remainder } : {}) };
  }
  if (kept) return { kind: 'already_entered', row: kept.row, date: kept.date, warnings: [kept.reason] };
  return firstProblem ?? explainNoMatch(card, input);
}

/**
 * Looking back through older parts of a score card for work the usual window does not
 * show: the date of the one packet that holds the written sheet, `none` if this part of
 * the card has none, the days themselves if more than one packet holds it (the student
 * redid it, so only a person can say which), and `passed` once the card is already
 * before the sheet (every packet at that level ends below it), so there is no point going further.
 */
export function packetHolding(card: CardRow[], levelSheets: LevelSheet[]): { date: string } | { ambiguous: string[] } | 'none' | 'passed' {
  const hits = new Set<string>();
  let sameLevel = 0;
  let below = 0;
  for (const r of card) {
    if (r.from == null || r.to == null) continue;
    for (const ls of levelSheets) {
      if (ls.level === '' || ls.level !== r.level) continue;
      sameLevel++;
      if (r.to < ls.sheet) below++;
      if (ls.sheet >= r.from && ls.sheet <= r.to) hits.add(r.date);
    }
  }
  if (hits.size === 1) return { date: [...hits][0]! };
  if (hits.size > 1) return { ambiguous: [...hits].sort() };
  return sameLevel > 0 && below === sameLevel ? 'passed' : 'none';
}

/** Why no planned packet fits, in the instructor's terms, with the nearest planned day if there is one. */
function explainNoMatch(card: CardRow[], input: EntryInput): EntryPlan {
  const date = input.targetDate || input.classDate;
  for (const ls of input.levelSheets) {
    const elsewhere = card.find((r) => r.date !== date && r.from === ls.sheet && (ls.level === '' || r.level === ls.level));
    if (elsewhere) {
      return input.strict
        ? { kind: 'review', reason: `${label(ls)} is planned for ${fmt(elsewhere.date)}, too far from ${fmt(date)} to confirm who this is`, noMatch: true }
        : { kind: 'review', reason: `${label(ls)} is planned for ${fmt(elsewhere.date)}, further from ${fmt(date)} than homework or working ahead`, suggestedDate: elsewhere.date };
    }
  }
  const t = card.find((r) => r.date === date);
  if (!t) return { kind: 'review', reason: `The KSIS score card does not show ${fmt(date)}`, offCard: true };
  const midSet = input.levelSheets.find((ls) => (ls.level === '' || ls.level === t.level) && t.from != null && t.to != null && ls.sheet > t.from && ls.sheet <= t.to);
  if (midSet) return { kind: 'review', reason: `The sheet says ${label(midSet)}, which starts partway through the ${t.level} ${t.from}–${t.to} packet KSIS planned for ${fmt(date)}`, noMatch: true };
  return {
    kind: 'review',
    reason:
      t.from == null
        ? `KSIS has ${t.level ? `"${t.level}"` : 'nothing planned'} on ${fmt(date)}, and no nearby day has ${input.levelSheets.map(label).join(' or ')}`
        : `KSIS planned ${t.level || '—'} ${t.from}–${t.to ?? '?'} for ${fmt(date)}, and no nearby day has ${input.levelSheets.map(label).join(' or ')}`,
    noMatch: true,
  };
}

function days(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

type Fit = { kind: 'fit'; scores: KsisScore[]; warnings: string[]; overflow?: KsisScore[] };
type NoFit = Extract<EntryPlan, { kind: 'review' }>;

/** The grades one reading of the marks gives for a packet of `planned` sheets — or why it does not fit. */
function scoresFor(marks: ParsedMarks, available: number, target: CardRow, start: number, date: string): Fit | NoFit {
  if (marks.kind === 'unreadable') return { kind: 'review', reason: marks.reason };
  if (marks.kind === 'none') return { kind: 'review', reason: 'No scores were written for this row' };
  const warnings: string[] = [];
  const tokens = marks.tokens;
  const runs = tokens.filter((t) => t === 'run').length;
  const fixed = tokens.length - runs;
  // How many sheets the marks cover: a written "(n)", or else the rest of the packet when a line fills it.
  const total = marks.count ?? (runs ? available : fixed);
  if (runs > 1) return { kind: 'review', reason: 'More than one straight line in the marks — cannot tell how many sheets each covers' };
  let scores: KsisScore[];
  if (runs === 1) {
    const span = total - fixed;
    if (span < 1) return { kind: 'review', reason: `The marks already cover ${fixed} sheets, so the straight line covers none — check the paper` };
    scores = tokens.flatMap((t) => (t === 'run' ? Array<KsisScore>(span).fill('***') : [t]));
    if (fixed === 0) warnings.push(`One line through the box — ${span} sheets recorded as correct`);
    else warnings.push(`Straight line read as ${span} correct sheet${span === 1 ? '' : 's'}`);
  } else {
    scores = tokens as KsisScore[];
  }
  if (scores.length > available) {
    // The rest go on to the next packet (see planEntry); a written count that says
    // otherwise is a real disagreement.
    if (marks.count != null && marks.count <= available) {
      return { kind: 'review', reason: `${scores.length} sheets marked from sheet ${start}, but the packet KSIS planned for ${fmt(date)} ends at ${target.to}` };
    }
    void date;
    return { kind: 'fit', scores: scores.slice(0, available), overflow: scores.slice(available), warnings };
  }
  if (scores.length < available) warnings.push(`${scores.length} of ${available} sheets marked (${start}–${start + scores.length - 1}); the rest left blank`);
  return { kind: 'fit', scores, warnings };
}

function emptyBoxes(r: CardRow): boolean {
  return r.scores.every((v) => normaliseScore(v) == null);
}

/** The packet planned after `target` on the card, if its boxes are empty and it follows on. */
function nextPacket(card: CardRow[], target: CardRow): CardRow | null {
  const later = card.filter((r) => r.date > target.date && r.from != null && r.to != null).sort((a, b) => a.date.localeCompare(b.date));
  const next = later[0];
  if (!next || !emptyBoxes(next) || days(target.date, next.date) > AHEAD_DAYS) return null;
  // The same level continuing, or a new level starting at its first sheet.
  if ((next.level === target.level && next.from === (target.to ?? 0) + 1) || next.from === 1 || next.level !== target.level) return next;
  return null;
}

/**
 * When nothing fits normally, the strongest remaining evidence, each accepted only when
 * exactly one packet on the card fits it, with empty boxes:
 *   far     the exact level and first sheet, up to EXACT_DAYS from the sheet's date;
 *   misread the sheet number off by a dropped or added hundreds digit (C 41 for C 141);
 *   letter  the exact sheet number at another level, within a week (a misread letter).
 */
function fallbackOptions(card: CardRow[], input: EntryInput, used: Set<string>) {
  const open = card.filter((r) => r.from != null && r.to != null && !used.has(r.date) && emptyBoxes(r));
  const near = (r: CardRow, limit: number) => Math.abs(days(input.classDate, r.date)) <= limit;
  type O = { row: CardRow; start: number; how: 'far' | 'misread' | 'letter'; dist: number; read?: string };
  const one = (hits: O[]): O[] => {
    const rows = new Set(hits.map((h) => h.row.date));
    return rows.size === 1 ? [hits[0]!] : [];
  };
  const far: O[] = [];
  const farLimit = input.strict ? 30 : EXACT_DAYS;
  for (const r of open) for (const ls of input.levelSheets) if ((ls.level === '' || ls.level === r.level) && ls.sheet === r.from && near(r, farLimit)) far.push({ row: r, start: r.from!, how: 'far', dist: days(input.classDate, r.date) });
  if (far.length) return one(far);
  const misread: O[] = [];
  for (const r of open)
    for (const ls of input.levelSheets) {
      if (!(ls.level === '' || ls.level === r.level) || !near(r, MISREAD_DAYS)) continue;
      if ([100, 200, -100, -200].some((k) => ls.sheet + k === r.from)) misread.push({ row: r, start: r.from!, how: 'misread', dist: days(input.classDate, r.date), read: `${ls.level}${ls.sheet}` });
    }
  if (misread.length) return one(misread);
  if (input.strict) return [];
  const letter: O[] = [];
  for (const r of open) for (const ls of input.levelSheets) if (ls.level !== '' && ls.level !== r.level && ls.sheet === r.from && near(r, 7)) letter.push({ row: r, start: r.from!, how: 'letter', dist: days(input.classDate, r.date) });
  return one(letter);
}

function toNotation(s: KsisScore): string {
  return s === '***' || s === '100' ? '-' : s === '0' ? '0' : s.slice(0, 1);
}

/** KSIS shows "100" for the 100% button and "***" for a perfect first attempt. */
export function normaliseScore(v: string | number | null | undefined): KsisScore | null {
  if (v == null) return null;
  const s = String(v).trim().replace('%', '');
  if (!s) return null;
  // Anything outside KSIS's button values is still "something is there": it stops a
  // write rather than being overwritten.
  return s as KsisScore;
}

function label(ls: LevelSheet): string {
  return `${ls.level}${ls.level ? ' ' : 'sheet '}${ls.sheet}`;
}

function fmt(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${Number(m)}/${Number(d)}`;
}
