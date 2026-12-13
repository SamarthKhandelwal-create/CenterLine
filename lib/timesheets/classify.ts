import { matchStudent, nameSimilarity, normaliseName, type MatchCandidate, type MatchResult, type RosterStudent } from './match';
import { parseLevelSheet, parseMarks, repairLevelSheet, type LevelSheet, type Subject } from './notation';

/**
 * The checks a row passes before it may go anywhere near KSIS, made without KSIS.
 * Runs when a scan is read and again whenever the instructor edits a row.
 *
 * A row comes out one of three ways:
 *   ready, confirm "none"  — CenterLine is sure who it is and what the sheet says.
 *   ready, confirm "plan"  — a short list of students it could be (a misspelled name,
 *                            two students with one name, a level KSIS does not show,
 *                            a level-sheet that needed repairing). The bot opens each
 *                            one's score card and enters the row only if exactly one
 *                            of them has exactly this packet planned for the day.
 *   needs_review / unmatched — nothing can settle it without a person.
 *
 * Every automatic path needs two independent things to agree (name and level, or name
 * and the KSIS plan), which is what keeps the error rate down as more goes in alone.
 */

export type RowFields = {
  name: string;
  subject: string;
  levelSheet: string;
  marks: string;
  allPerfect: boolean;
  /** Fields the reader flagged as uncertain. */
  unclear: string[];
  levelSheetCorrected: boolean;
  /** The name is crossed off on the sheet: the centre's mark for "already entered in KSIS". */
  struckThrough?: boolean;
};

export type Candidate = { studentGuid: string; name: string; subject: Subject; level: string; score: number };

/** One student the KSIS check will try, with the readings of the level-sheet that fit them. */
export type ShortlistEntry = {
  studentGuid: string;
  classId: string;
  studentName: string;
  levelSheets: LevelSheet[];
  /** The student is certain; only the written level is in doubt (a misread, or a practice packet). */
  trustSheetNumber?: boolean;
  /** How closely the written name matches this student (1 = exactly). */
  nameScore?: number;
};

export type Classification = {
  status: 'ready' | 'needs_review' | 'unmatched' | 'ignored';
  confirm: 'none' | 'plan';
  subject: Subject | null;
  studentGuid: string | null;
  classId: string | null;
  studentName: string | null;
  shortlist: ShortlistEntry[];
  issues: string[];
  warnings: string[];
  candidates: Candidate[];
};

/** Written spelling (normalised) -> student, learned from the instructor's corrections. */
export type Aliases = Map<string, string>;

/** Below this a name is not even a suggestion, whatever the level says. */
const SHORTLIST_NAME = 0.5;
const MAX_SHORTLIST = 4;

export function classifyRow(
  fields: RowFields,
  roster: RosterStudent[],
  /** The instructor's choice of student, which overrides name matching. */
  chosenGuid?: string | null,
  aliases: Aliases = new Map(),
  /** An independent second reading of the same row, when there is one. */
  second?: RowFields | null,
  /** Names the instructor listed as students who are not in KSIS. */
  nonStudents: string[] = [],
): Classification {
  if ((fields.struckThrough || second?.struckThrough) && !chosenGuid) {
    return {
      status: 'ignored',
      confirm: 'none',
      subject: asSubject(fields.subject),
      studentGuid: null,
      classId: null,
      studentName: null,
      shortlist: [],
      issues: [],
      warnings: ['Name crossed off on the sheet — already entered, so skipped'],
      candidates: [],
    };
  }
  // On the centre's own list of students who are not in KSIS: straight to Not in KSIS,
  // unless the name is exactly a KSIS student's (the list is matched loosely).
  if (!chosenGuid && nonStudents.length) {
    const names = [fields.name, second?.name].filter((x): x is string => !!x && !!normaliseName(x));
    const listed = nonStudents.find((n) => names.some((w) => nameSimilarity(w, n) >= 0.8));
    const exactKsis = roster.some((s) => names.some((w) => nameSimilarity(w, s.name) >= 0.95));
    if (listed && !exactKsis) {
      return {
        status: 'unmatched',
        confirm: 'none',
        subject: asSubject(fields.subject),
        studentGuid: null,
        classId: null,
        studentName: null,
        shortlist: [],
        issues: [`${listed} is on the centre's list of students not in KSIS`],
        warnings: [],
        candidates: [],
      };
    }
  }
  const issues: string[] = [];
  const warnings: string[] = [];
  let subject: Subject | null = asSubject(fields.subject) ?? asSubject(second?.subject);
  let candidates: Candidate[] = [];
  let shortlist: ShortlistEntry[] = [];
  let pick: { student: RosterStudent; classId: string; level: string } | null = null;
  const levelTexts = [...new Set([fields.levelSheet, second?.levelSheet].filter((x): x is string => !!x))];

  const remembered = !chosenGuid ? (aliases.get(normaliseName(fields.name)) ?? (second ? aliases.get(normaliseName(second.name)) : undefined)) : undefined;
  const fixedGuid = chosenGuid || remembered;

  if (fixedGuid) {
    const student = roster.find((s) => s.studentGuid === fixedGuid);
    if (!student) issues.push('The chosen student is no longer in the KSIS roster');
    else {
      if (remembered) warnings.push(`"${fields.name}" is a remembered spelling of ${student.name}`);
      const onlySubject = student.subjects.length === 1 ? student.subjects[0] : undefined;
      if (!subject && onlySubject) {
        subject = onlySubject.subject;
        warnings.push(`Subject not written; ${student.name} only takes ${subjectName(subject)}`);
      }
      const enrolment = student.subjects.find((s) => s.subject === subject);
      if (!subject) issues.push('Subject (M/R) not written');
      else if (!enrolment) issues.push(`${student.name} is not enrolled in ${subjectName(subject)} in KSIS`);
      else pick = { student, classId: enrolment.classId, level: enrolment.level };
    }
  } else {
    // Try every name reading and, without a subject, both subjects.
    const names = [...new Set([fields.name, second?.name].filter((x): x is string => !!x && !!normaliseName(x)))];
    const subjects: Subject[] = subject ? [subject] : ['M', 'R'];
    const results: { s: Subject; r: MatchResult }[] = [];
    for (const s of subjects) for (const n of names) for (const ls of levelTexts.length ? levelTexts : ['']) results.push({ s, r: matchStudent(roster, n, s, ls) });

    const sure = new Map<string, { s: Subject; c: MatchCandidate }>();
    for (const { s, r } of results) if (r.kind === 'matched' && r.best.enrolment) sure.set(`${r.best.student.studentGuid}:${s}`, { s, c: r.best });

    if (sure.size === 1) {
      const { s, c } = [...sure.values()][0]!;
      if (!subject) warnings.push(`Subject not written; matched as ${subjectName(s)} from the level`);
      subject = s;
      pick = { student: c.student, classId: c.enrolment!.classId, level: c.enrolment!.level };
      if (c.nameScore < 0.95) warnings.push(`"${fields.name}" read as ${c.student.name}`);
    } else {
      // Not sure: everyone the name could be, for the KSIS check to settle.
      const pool = new Map<string, { s: Subject; c: MatchCandidate }>();
      for (const { s, r } of results) {
        const list = r.kind === 'matched' ? [r.best, ...r.others] : r.kind === 'ambiguous' || r.kind === 'not_enrolled' ? r.candidates : [];
        for (const c of list) {
          const k = `${c.student.studentGuid}:${s}`;
          const prev = pool.get(k);
          if (!prev || prev.c.score < c.score) pool.set(k, { s, c });
        }
      }
      candidates = dedupe([...pool.values()].map(({ s, c }) => toCandidate(c, s)));
      shortlist = [...pool.values()]
        .filter(({ c }) => c.enrolment && c.nameScore >= SHORTLIST_NAME)
        .sort((a, b) => b.c.score - a.c.score)
        .map(({ s, c }) => {
          const r = readingsFor(levelTexts, s, c.enrolment!.level);
          // Another level too: the KSIS check settles it (it needs that exact packet
          // planned for the student), instead of the row waiting for a person first.
          return { s, c, levelSheets: [...r.exact, ...r.repaired, ...r.otherLevel] };
        })
        .map(({ s, c, levelSheets }) => ({
          studentGuid: c.student.studentGuid,
          classId: c.enrolment!.classId,
          studentName: c.student.name,
          levelSheets,
          nameScore: Math.round(c.nameScore * 100) / 100,
          s,
        }))
        .filter((e) => e.levelSheets.length > 0)
        .slice(0, MAX_SHORTLIST)
        .map(({ s, ...e }) => {
          if (!subject && [...pool.values()].every((p) => p.s === s)) subject = s;
          return e;
        });

      if (candidates.length === 0) {
        return {
          status: 'unmatched',
          confirm: 'none',
          subject,
          studentGuid: null,
          classId: null,
          studentName: null,
          shortlist: [],
          issues: [`No student called "${fields.name}" in KSIS`],
          warnings,
          candidates,
        };
      }
      if (shortlist.length === 0) {
        if (!subject) issues.push('Subject (M/R) not written, and the level does not settle it');
        const amb = results.find((x) => x.r.kind === 'ambiguous')?.r;
        const ne = results.find((x) => x.r.kind === 'not_enrolled')?.r;
        if (amb?.kind === 'ambiguous') issues.push(amb.reason);
        else if (ne?.kind === 'not_enrolled' && subject)
          issues.push(`"${fields.name}" matches ${ne.candidates[0]?.student.name ?? 'a student'}, who is not enrolled in ${subjectName(subject)}`);
        else issues.push(`"${fields.name}" fits more than one student`);
      } else {
        warnings.push(
          shortlist.length === 1
            ? `"${fields.name}" is not an exact match for ${shortlist[0]!.studentName}; entered only if KSIS has this exact packet planned for them that day`
            : `"${fields.name}" could be ${shortlist.map((e) => e.studentName).join(' or ')}; entered only if exactly one of them has this packet planned that day`,
        );
      }
    }
  }

  // The level-sheet, for a student we are sure of.
  let confirm: 'none' | 'plan' = shortlist.length ? 'plan' : 'none';
  if (pick && subject) {
    const r = readingsFor(levelTexts, subject, pick.level);
    if (r.exact.length) {
      // As written, at the student's level. The normal case.
    } else if (r.repaired.length) {
      confirm = 'plan';
      shortlist = [{ studentGuid: pick.student.studentGuid, classId: pick.classId, studentName: pick.student.name, levelSheets: r.repaired }];
      warnings.push(`Level-sheet "${fields.levelSheet}" read as ${r.repaired.map((x) => `${x.level} ${x.sheet}`).join(' or ')}; entered only if KSIS has that packet planned that day`);
    } else if (r.otherLevel.length) {
      // Not the student's KSIS level: a practice packet, or the student has moved up.
      confirm = 'plan';
      // Also the bare sheet number ("A126" for a 2A student is likely 2A 126): the KSIS check
      // only accepts it if it is exactly the packet planned for that student that day.
      const bare = levelTexts
        .map((t) => /(\d{1,3})\s*[ab]?\s*$/i.exec(t)?.[1])
        .filter((d): d is string => !!d)
        .map((d) => ({ level: pick!.level, sheet: Number(d) }))
        .filter((ls) => ls.sheet >= 1 && ls.sheet <= 200 && !r.otherLevel.some((o) => o.sheet === ls.sheet && o.level === ls.level));
      shortlist = [{ studentGuid: pick.student.studentGuid, classId: pick.classId, studentName: pick.student.name, levelSheets: [...r.otherLevel, ...bare], trustSheetNumber: true, nameScore: 1 }];
      warnings.push(
        `Level ${[...new Set(r.otherLevel.map((x) => x.level))].join(' or ')} is not ${pick.student.name}'s level in the KSIS student list (${pick.level}); entered only if KSIS has this packet planned that day — otherwise it is probably a practice packet`,
      );
    } else {
      issues.push(fields.levelSheet ? `"${fields.levelSheet}" is not a worksheet level and number` : 'No level-sheet written');
    }
  }
  if (fields.levelSheetCorrected) warnings.push('The level-sheet was crossed out and rewritten');

  // Marks. A second reading can stand in for an unsure or unreadable first one; the
  // planner then uses whichever reading fits the packet, and holds a real disagreement.
  const m1 = parseMarks(fields.marks, fields.allPerfect);
  const m2 = second ? parseMarks(second.marks, second.allPerfect) : null;
  const readable = (m: typeof m1 | null) => m?.kind === 'sheets';
  if (!readable(m1) && !readable(m2)) {
    if (m1.kind === 'unreadable') issues.push(m1.reason);
    else if (m2?.kind === 'unreadable') issues.push(m2.reason);
    else issues.push('No scores written');
  } else if (fields.unclear.includes('marks') && !second) {
    issues.push('The reader was unsure of the scores');
  } else if (fields.unclear.includes('marks') && second && second.marks === fields.marks && second.allPerfect === fields.allPerfect) {
    warnings.push('The first reading was unsure of the scores; a second reading agrees');
  }
  if (fields.unclear.includes('levelSheet')) warnings.push('The reader was unsure of the level-sheet; KSIS will confirm it');

  const placed = !!pick || shortlist.length > 0;
  return {
    status: issues.length === 0 && placed ? 'ready' : 'needs_review',
    confirm,
    subject,
    studentGuid: pick?.student.studentGuid ?? null,
    classId: pick?.classId ?? null,
    studentName: pick?.student.name ?? null,
    shortlist,
    issues,
    warnings,
    candidates,
  };
}

/** Readings of the written level-sheet(s) for a student at `level`: as written, repaired, or at another level. */
function readingsFor(texts: string[], subject: Subject, level: string) {
  const exact: LevelSheet[] = [];
  const repaired: LevelSheet[] = [];
  const otherLevel: LevelSheet[] = [];
  const push = (list: LevelSheet[], r: LevelSheet) => {
    if (!list.some((x) => x.level === r.level && x.sheet === r.sheet)) list.push(r);
  };
  for (const t of texts) {
    for (const r of parseLevelSheet(t, subject)) {
      if (r.level === level || r.level === '') push(exact, { level, sheet: r.sheet });
      else push(otherLevel, r);
    }
  }
  if (!exact.length) for (const t of texts) for (const r of repairLevelSheet(t, subject, level)) push(repaired, r);
  return { exact, repaired, otherLevel };
}

type DupRow = { id: string; day?: string; studentGuid: string | null; subject: string | null; levelSheet: string; status: string; issues: string[] };

/**
 * Kept for callers, but no longer holds anything: the centre confirmed that the same
 * packet appearing twice is a planned repeat, and each copy goes on its own planned
 * row (see `usedRows` in plan.ts).
 */
export function flagDuplicates<T extends DupRow>(rows: T[]): T[] {
  return rows;
}

/** The old duplicate hold, for reference in tests of the history. */
export function findDuplicates<T extends DupRow>(rows: T[]): T[] {
  const seen = new Map<string, T[]>();
  for (const r of rows) {
    if (!r.studentGuid || !r.subject || r.status === 'ignored') continue;
    const k = `${r.day ?? ''}:${r.studentGuid}:${r.subject}:${r.levelSheet.toUpperCase().replace(/[\s.]/g, '').replace(/(\d)[AB]$/, '$1')}`;
    seen.set(k, [...(seen.get(k) ?? []), r]);
  }
  for (const group of seen.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      const msg = `The same packet appears ${group.length} times for this student on this scan`;
      if (!r.issues.includes(msg)) r.issues = [...r.issues, msg];
      if (r.status === 'ready') r.status = 'needs_review';
    }
  }
  return rows;
}

function asSubject(v: string | null | undefined): Subject | null {
  return v === 'M' || v === 'R' ? v : null;
}

function toCandidate(c: MatchCandidate, s: Subject): Candidate {
  return {
    studentGuid: c.student.studentGuid,
    name: c.student.name,
    subject: s,
    level: c.enrolment?.level ?? '',
    score: Math.round(c.score * 100) / 100,
  };
}

function dedupe(cs: Candidate[]): Candidate[] {
  const m = new Map<string, Candidate>();
  for (const c of cs.sort((a, b) => b.score - a.score)) if (!m.has(c.studentGuid)) m.set(c.studentGuid, c);
  return [...m.values()].slice(0, 6);
}

function subjectName(s: Subject): string {
  return s === 'M' ? 'Math' : 'Reading';
}
