import { parseLevelSheet, type LevelSheet, type Subject } from './notation';

/**
 * Who a handwritten first name on the sheet is.
 *
 * The sheet carries a first name only, and first names repeat in a 200-student centre
 * (three with one name on one page). Name similarity alone cannot tell them apart, so the
 * subject and the level-sheet written beside the name are used as evidence: an Arun on
 * "B126a" in Math is the Arun whose KSIS Math level is B. When the evidence does not
 * separate the candidates the row is ambiguous and a person picks — never the
 * first match.
 */

export type RosterSubject = {
  subject: Subject;
  classId: string;
  /** KSIS current worksheet level, e.g. "C", "BII", "2A". */
  level: string;
  /** KSIS current worksheet number (end of the last block reported). */
  currentNo: number | null;
};

export type RosterStudent = {
  studentGuid: string;
  studentId: string;
  /** As KSIS shows it: family name first, e.g. "Lindqvist Nora". */
  name: string;
  subjects: RosterSubject[];
};

export type MatchCandidate = {
  student: RosterStudent;
  enrolment: RosterSubject | null;
  nameScore: number;
  score: number;
  /** The reading of the level-sheet that agrees with this student, when one does. */
  levelSheet: LevelSheet | null;
  /** The level written on the sheet is this student's current KSIS level. */
  levelAgrees: boolean;
};

export type MatchResult =
  | { kind: 'matched'; best: MatchCandidate; others: MatchCandidate[] }
  | { kind: 'ambiguous'; candidates: MatchCandidate[]; reason: string }
  | { kind: 'not_enrolled'; candidates: MatchCandidate[] }
  | { kind: 'unmatched' };

/** Close enough to auto-match, but only alongside an agreeing level. */
const STRONG_NAME = 0.8;
/** Spelled the same once case, spaces and accents are ignored. */
const EXACT_NAME = 0.95;
const WEAK_NAME = 0.67;
/** A poor spelling is only considered when the student's KSIS level matches the sheet. */
const LEVEL_RESCUED_NAME = 0.45;
/** How far ahead the winner must be before a second candidate stops mattering. */
const CLEAR_MARGIN = 0.15;

export function normaliseName(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
}

/** Similarity 0–1 between a written first name and a KSIS name. */
export function nameSimilarity(written: string, ksisName: string): number {
  const w = normaliseName(written);
  if (!w) return 0;
  const tokens = ksisName.split(/[\s,]+/).map(normaliseName).filter(Boolean);
  // KSIS puts the family name first, so the given names are everything after it. Try
  // each token, the given names run together ("Mohammad Zion" -> "mohammadzion") and
  // the whole name, and keep the best.
  const forms = new Set<string>(tokens);
  if (tokens.length > 1) forms.add(tokens.slice(1).join(''));
  forms.add(tokens.join(''));
  let best = 0;
  for (const f of forms) best = Math.max(best, ratio(w, f));
  return best;
}

function ratio(a: string, b: string): number {
  if (a === b) return 1;
  const d = levenshtein(a, b);
  const r = 1 - d / Math.max(a.length, b.length);
  // A written short form of a longer name ("Alex" for "Alexander").
  if (a.length >= 3 && b.startsWith(a)) return Math.max(r, 0.82);
  return r;
}

export function levenshtein(a: string, b: string): number {
  const prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(tmp + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

export function matchStudent(
  roster: RosterStudent[],
  writtenName: string,
  subject: Subject | null,
  writtenLevelSheet: string | null,
): MatchResult {
  const scored: MatchCandidate[] = [];
  for (const student of roster) {
    const nameScore = nameSimilarity(writtenName, student.name);
    // A badly spelled name ("Marius" for Dariusz) is still worth suggesting when the
    // level fits — but only as a suggestion; see the auto-match rule below.
    if (nameScore < LEVEL_RESCUED_NAME) continue;
    const enrolment = subject ? (student.subjects.find((s) => s.subject === subject) ?? null) : null;
    let score = nameScore;
    let levelSheet: LevelSheet | null = null;
    let levelAgrees = false;
    if (enrolment) {
      const readings = parseLevelSheet(writtenLevelSheet, enrolment.subject);
      const exact = readings.find((r) => r.level === enrolment.level);
      if (exact) {
        levelSheet = exact;
        levelAgrees = true;
        score += 0.3;
        if (enrolment.currentNo != null && Math.abs(exact.sheet - enrolment.currentNo) <= 40) score += 0.1;
      } else if (readings.some((r) => r.level === '')) {
        // A sheet number with no level written: it is this student's current level or nothing.
        const sheet = readings.find((r) => r.level === '')!.sheet;
        levelSheet = { level: enrolment.level, sheet };
      }
    }
    if (nameScore < WEAK_NAME && !levelAgrees) continue;
    scored.push({ student, enrolment, nameScore, score, levelSheet, levelAgrees });
  }

  if (scored.length === 0) return { kind: 'unmatched' };

  const enrolled = scored.filter((c) => c.enrolment).sort((a, b) => b.score - a.score);
  if (enrolled.length === 0) {
    const named = scored.filter((c) => c.nameScore >= WEAK_NAME);
    return named.length ? { kind: 'not_enrolled', candidates: named.sort((a, b) => b.score - a.score) } : { kind: 'unmatched' };
  }

  const [best, ...rest] = enrolled;
  if (!best) return { kind: 'unmatched' };
  const runnerUp = rest[0];
  // Automatic only when the name is close AND the level agrees, or the name is exact.
  // Everything else is a suggestion the instructor confirms.
  const sure =
    (best.nameScore >= STRONG_NAME && best.levelAgrees) || best.nameScore >= EXACT_NAME;
  if (sure && (!runnerUp || best.score - runnerUp.score >= CLEAR_MARGIN)) {
    return { kind: 'matched', best, others: rest };
  }
  return {
    kind: 'ambiguous',
    candidates: enrolled.slice(0, 5),
    reason:
      runnerUp && best.score - runnerUp.score < CLEAR_MARGIN
        ? `"${writtenName}" could be ${enrolled
            .slice(0, 3)
            .map((c) => c.student.name)
            .join(' or ')}`
        : `"${writtenName}" is not an exact match — is it ${best.student.name}?`,
  };
}
