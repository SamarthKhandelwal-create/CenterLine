/**
 * The handwritten notation on a Kumon time sheet, turned into data.
 *
 * Nothing here guesses. A level-sheet like "A116a" genuinely has three readings
 * (A 116, AI 16, AII 6 — a Roman I is written as a 1), so the parser returns every
 * reading that is a real Kumon worksheet and lets the caller pick one with evidence:
 * the student's current KSIS level, and later the sheets KSIS has planned for that day.
 */

export type Subject = 'M' | 'R';

/** KSIS's own subject codes, as they appear in Report B. */
export const KSIS_SUBJECT_CODE: Record<Subject, string> = { M: '010', R: '022' };

const PRE_A = ['7A', '6A', '5A', '4A', '3A', '2A'];
const MATH_LEVELS = new Set([...PRE_A, ...'ABCDEFGHIJKLMNO'.split(''), 'X']);
const READING_LEVELS = new Set([
  ...PRE_A,
  ...['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].flatMap((l) => [`${l}I`, `${l}II`]),
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
]);

export function isLevel(subject: Subject, level: string): boolean {
  return (subject === 'M' ? MATH_LEVELS : READING_LEVELS).has(level);
}

/** Worksheets are numbered 1–200 within a level. */
const MAX_SHEET = 200;

export type LevelSheet = { level: string; sheet: number };

/**
 * Every real worksheet a written level-sheet could mean. Empty when the cell is blank
 * or nothing sensible can be read from it.
 *
 * Handles: a trailing page letter ("146a"), spaces ("DI 81a"), Roman numerals written
 * as 1, l or | ("D11 1a" = DII 1), and a sheet number with no level at all ("5a"), which
 * comes back with level "" for the caller to fill from the student's current level.
 */
export function parseLevelSheet(raw: string | null | undefined, subject: Subject): LevelSheet[] {
  if (!raw) return [];
  // A range ("H111-115", "E81-5", "K 71-75") names the packet by its first sheet.
  const range = splitRange(raw);
  let s = (range ? range.start : raw).toUpperCase().replace(/[\s.\-_]/g, '');
  // The page side: "146a" / "146b". Only strip it when it follows a digit, or "2A" loses its A.
  s = s.replace(/(\d)[AB]$/, '$1');
  // Roman numeral strokes that are not digits.
  s = s.replace(/[L|!]/g, '1');
  if (!s) return [];

  if (/^\d{1,3}$/.test(s)) {
    const sheet = Number(s);
    return sheet >= 1 && sheet <= MAX_SHEET ? [{ level: '', sheet }] : [];
  }

  // A Roman I after the level letter is the same stroke as a 1 ("DI81" = "D181").
  const head = /^(\d?A|[A-OX])(.*)$/.exec(s);
  if (!head) return [];
  const m = /^(\d?A|[A-OX])(\d+)$/.exec((head[1] ?? '') + (head[2] ?? '').replace(/I/g, '1'));
  if (!m) return [];
  const letter = m[1] ?? '';
  const digits = m[2] ?? '';

  const out: LevelSheet[] = [];
  // Peel 0, 1 or 2 leading "1"s off the digits as Roman numerals.
  for (let roman = 0; roman <= 2; roman++) {
    const lead = digits.slice(0, roman);
    if (lead !== '1'.repeat(roman)) break;
    const rest = digits.slice(roman);
    if (!rest || rest.startsWith('0')) continue;
    const sheet = Number(rest);
    const level = letter + 'I'.repeat(roman);
    if (sheet >= 1 && sheet <= MAX_SHEET && isLevel(subject, level)) out.push({ level, sheet });
  }
  return out;
}

/** "H111-115" -> start "H111", 5 sheets. "E81-5" -> start "E81", 5 sheets. Null when not a range. */
export function splitRange(raw: string): { start: string; count: number } | null {
  const m = /^(.*?)(\d+)\s*[-–]\s*(\d+)\s*[ab]?$/i.exec(raw.trim());
  if (!m) return null;
  const head = m[1] ?? '';
  const a = m[2] ?? '';
  const bShort = m[3] ?? '';
  // "81-5" means 81–85: the end can be written with only its last digits.
  const b = bShort.length < a.length ? a.slice(0, a.length - bShort.length) + bShort : bShort;
  const count = Number(b) - Number(a) + 1;
  if (!head.trim() && !/[A-Z]/i.test(head)) return count >= 1 && count <= 10 ? { start: a, count } : null;
  return count >= 1 && count <= 10 ? { start: head + a, count } : null;
}

/** Characters that handwriting and scanning turn into each other, digit -> letter. */
const CONFUSABLE: Record<string, string> = { '6': 'G', '0': 'D', '1': 'I', '5': 'S', '7': 'J', '8': 'B', '2': 'Z', '4': 'A' };

/**
 * Readings of a level-sheet that only make sense given the student's KSIS level:
 * "681a" for a level-G student is G 81 (a G read as a 6), "D51" for a DI student is
 * DI 51 (the Roman I left off), "1A 56" for an AI student is AI 56. Each is a guess,
 * so a row read this way is only entered when the student's score card has exactly
 * that packet planned for the day.
 */
export function repairLevelSheet(raw: string | null | undefined, subject: Subject, knownLevel: string): LevelSheet[] {
  if (!raw || !knownLevel) return [];
  const direct = parseLevelSheet(raw.replace(/\//g, '1'), subject);
  if (direct.some((r) => r.level === knownLevel)) return direct.filter((r) => r.level === knownLevel);
  const range = splitRange(raw);
  const s = (range ? range.start : raw).toUpperCase().replace(/[\s.\-_]/g, '').replace(/\//g, '1').replace(/(\d)[AB]$/, '$1');
  const out: LevelSheet[] = [];
  const add = (cand: string) => {
    for (const r of parseLevelSheet(cand, subject)) if (r.level === knownLevel && !out.some((o) => o.sheet === r.sheet)) out.push(r);
  };
  // A level letter misread as a digit.
  const first = s[0] ?? '';
  if (CONFUSABLE[first]) add(CONFUSABLE[first] + s.slice(1));
  // A Roman numeral left off, or written before the letter ("1A56" for AI 56).
  const base = knownLevel.replace(/I+$/, '');
  if (base !== knownLevel) {
    const digits = s.startsWith(base) ? s.slice(base.length) : s.startsWith('1' + base) ? s.slice(base.length + 1) : null;
    if (digits && /^\d{1,3}$/.test(digits)) add(knownLevel + digits.replace(/^0+/, ''));
  }
  return out;
}

/** The values KSIS's Worksheet Score buttons write into a score cell. */
export type KsisScore = '***' | '100' | '90' | '80' | '70' | '69' | '0';

export type ParsedMarks =
  /**
   * In order, one token per mark. 'run' is a straight line drawn through several
   * sheets: "these were all correct". How many sheets it covers is not written — it
   * is whatever is left of the packet KSIS planned, worked out in plan.ts.
   */
  | {
      kind: 'sheets';
      tokens: MarkToken[];
      /** A written total ("——— (5)"): how many sheets the marks cover. */
      count?: number;
    }
  | { kind: 'none' }
  | { kind: 'unreadable'; reason: string };

export type MarkToken = KsisScore | 'run';

/**
 * Marks as the centre writes them:
 *   "-"   one short dash: one sheet, all correct (KSIS ***)
 *   "~"   one straight line through several sheets: all of them correct
 *   9/8/7 one sheet at 90/80/70; 6 or lower is KSIS's "69% and below"
 *   "100" the whole packet correct (same as a single line through the box)
 * So "8-6~" is: 80, correct, 60s, then the rest of the packet correct.
 *
 * A mark on its own of two digits ("90", "99", "86") is that one sheet's percentage —
 * the centre's convention — so it becomes the KSIS bucket it falls in (99 → 90%).
 * `percentReadings` offers the same reading for two-digit groups between dashes
 * ("-97-79-"), and the KSIS packet decides which reading fits.
 */
export function parseMarks(raw: string | null | undefined, singleLine = false): ParsedMarks {
  let s = (raw ?? '').replace(/\s+/g, '');
  // A total in brackets: "~(5)" is five correct sheets, "~8-(10)" ten sheets in all.
  let count: number | undefined;
  const total = /\((\d{1,2})\)/.exec(s);
  if (total) {
    count = Number(total[1]);
    s = s.replace(total[0], '');
    if (count < 1 || count > 10) return { kind: 'unreadable', reason: `"(${count})" is not a number of sheets in a packet` };
    if (!s) return { kind: 'sheets', tokens: ['run'], count };
  }
  if (singleLine) return { kind: 'sheets', tokens: ['run'], count };
  if (!s) return { kind: 'none' };
  // "100", or "100" followed by a line: the whole packet correct.
  if (/^100%?[~—–_-]*$/.test(s) && !/^100-+[^-]/.test(s)) return { kind: 'sheets', tokens: ['run'] };

  // A page letter or stray tick after the marks ("9-899a") is noise from the pen.
  const cleaned = s.replace(/[a-z]+$/i, '').replace(/[—–_]/g, '~');
  if (/[^0-9\-~]/.test(cleaned)) {
    return { kind: 'unreadable', reason: `The marks contain characters that are not scores: "${raw}"` };
  }
  const pct = /^(\d\d)%?$/.exec(cleaned);
  if (pct) return { kind: 'sheets', tokens: [percentToScore(Number(pct[1]))], ...(count !== undefined ? { count } : {}) };
  if (cleaned.includes('0')) {
    // A 0 only belongs to a percentage: read "-90-" style groups that way, or not at all.
    const alt = percentReadings(raw ?? '');
    if (alt) return alt;
    return { kind: 'unreadable', reason: `"${cleaned}" has a 0 that is not part of a two-digit score — check the paper` };
  }

  const tokens: MarkToken[] = [];
  for (const ch of cleaned) {
    if (ch === '~') {
      if (tokens[tokens.length - 1] !== 'run') tokens.push('run');
    } else if (ch === '-') tokens.push('***');
    else tokens.push(digitToScore(Number(ch)));
  }
  if (tokens.length === 0) return { kind: 'none' };
  if (tokens.filter((t) => t !== 'run').length > 10) {
    return { kind: 'unreadable', reason: `${tokens.length} marks is more than a packet's ten sheets` };
  }
  if (count !== undefined && !tokens.includes('run') && tokens.length !== count) {
    return { kind: 'unreadable', reason: `${tokens.length} marks but "(${count})" sheets written` };
  }
  return count !== undefined ? { kind: 'sheets', tokens, count } : { kind: 'sheets', tokens };
}

/** A written percentage for one sheet, as the KSIS button it falls under. */
export function percentToScore(p: number): KsisScore {
  if (p >= 90) return '90';
  if (p >= 80) return '80';
  if (p >= 70) return '70';
  return '69';
}

/**
 * The other reading of marks with two-digit groups between dashes: "-97-79-69-" as
 * seven sheets (correct, 97%, correct, 79%, …) rather than ten single digits. Null
 * when there is no such group. The planner keeps whichever reading fits the packet.
 */
export function percentReadings(raw: string): ParsedMarks | null {
  const s = raw.replace(/\s+/g, '').replace(/\(\d{1,2}\)/, '').replace(/[a-z]+$/i, '').replace(/[—–_]/g, '~');
  const groups = s.split(/([-~])/).filter(Boolean);
  if (!groups.some((g) => /^\d\d$/.test(g))) return null;
  const tokens: MarkToken[] = [];
  for (const g of groups) {
    if (g === '-') tokens.push('***');
    else if (g === '~') {
      if (tokens[tokens.length - 1] !== 'run') tokens.push('run');
    }
    else if (/^\d\d$/.test(g)) tokens.push(percentToScore(Number(g)));
    else if (/^[1-9]$/.test(g)) tokens.push(digitToScore(Number(g)));
    else return null;
  }
  return tokens.length && tokens.filter((t) => t !== 'run').length <= 10 ? { kind: 'sheets', tokens } : null;
}

function digitToScore(d: number): KsisScore {
  if (d === 9) return '90';
  if (d === 8) return '80';
  if (d === 7) return '70';
  // KSIS has a single "69% and below" button.
  return '69';
}

/**
 * Minutes from the Time column. Accepts "38", "1:38" (h:mm) and "38m". A dash or blank
 * is null — the student did not record a time, which is common and not an error.
 */
export function parseMinutes(raw: string | null | undefined): number | null {
  const s = (raw ?? '').trim().toLowerCase().replace(/(mins?|m)$/, '').trim();
  if (!s || /^[-—–_]+$/.test(s)) return null;
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2]);
  if (/^\d{1,3}$/.test(s)) return Number(s);
  return NaN;
}

/** Score-cell column (1–10) a sheet number lands in on the KSIS score card. */
export function scoreColumn(sheet: number): number {
  return ((sheet - 1) % 10) + 1;
}
