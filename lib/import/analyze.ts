import 'server-only';
import { and, eq, inArray } from 'drizzle-orm';
import { db as defaultDb, type Db } from '@/db';
import {
  centre as centreT,
  guardian as guardianT,
  student as studentT,
  studentGuardian,
  studentImportKey,
  studentSchedule,
} from '@/db/schema';
import { DEFAULT_SUBJECT_TIMES, expectedMinutesFor, subjectTimesOf } from '@/lib/students/expected-minutes';
import { formatScheduleTime, parseScheduleTime, weekdayShortName } from '@/lib/schedule/weekday';
import { detectHeaderRow, parseSpreadsheet } from './parse';
import { matchColumns, type ColumnMapping } from './match-columns';
import {
  canonicalSubjects,
  fullNameKey,
  lastInitialOf,
  normalizePhone,
  normalizeReleaseMode,
  normalizeStatus,
  splitName,
  titleCase,
} from './normalize';

export type CandidateStudent = {
  sourceId: string | null;
  firstName: string;
  lastName: string;
  lastInitial: string;
  subjects: string[];
  expectedMinutes: number | null;
  status: 'active' | 'inactive';
  releaseMode: 'guardian_pickup' | 'self_release' | null;
  guardianName: string | null;
  guardianPhone: string | null;
  /**
   * The days this student attends. Null when the file carried no day columns at all,
   * which is what tells the commit to leave an existing schedule alone rather than
   * read "no days" as "clear their week".
   */
  schedule: { weekday: number; startsAt: string | null; note: string | null }[] | null;
  rowNumbers: number[];
};

export type ImportItem = {
  action: 'new' | 'updated' | 'unchanged' | 'ambiguous';
  matchedStudentId: string | null;
  candidate: CandidateStudent;
  changes: { field: string; from: string; to: string }[];
  /** Populated for 'ambiguous': the instructor picks which student this row is. */
  options?: { id: string; label: string }[];
  /**
   * The allowance this row should end up with, resolved against the stored student:
   * the file's figure if it stated one, otherwise derived from the subject count.
   * Carried through to the commit so the number the instructor approved in the review
   * screen is exactly the number written. Absent on new and ambiguous rows, where
   * there is no stored student to resolve against.
   */
  resolvedExpectedMinutes?: number;
  warnings: string[];
};

export type ImportPlan = {
  headerRowIndex: number;
  headers: string[];
  mapping: ColumnMapping;
  unmappedHeaders: string[];
  items: ImportItem[];
  counts: { new: number; updated: number; unchanged: number; ambiguous: number };
};

function cell(row: string[], index: number | undefined): string {
  if (index === undefined) return '';
  return row[index] ?? '';
}

/**
 * Whether a wide subject column is ticked for this row. Exports mark enrolment with
 * "Y", "Yes", "1" or an "X", and "U" — a student enrolled in the subject whose
 * worksheets are on hold. A blank, "N", "D" or "0" means not enrolled.
 */
function isAffirmative(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!v) return false;
  return v === 'y' || v === 'yes' || v === '1' || v === 'x' || v === 'true' || v === 'u';
}

/**
 * Rows -> candidate students.
 *
 * One row per student-subject is the norm in Kumon exports: "Aiden Chen, Math" and
 * "Aiden Chen, Reading" are ONE student with two subjects. Rows are grouped by the
 * strongest identity available (source id, else normalised full name) and merged.
 */
export function groupRows(rows: string[][], mapping: ColumnMapping, headerRowIndex: number) {
  const groups = new Map<string, CandidateStudent>();
  const warnings: string[] = [];

  for (let i = headerRowIndex + 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || row.every((c) => c === '')) continue;

    let firstName = titleCase(cell(row, mapping.firstName));
    let lastName = titleCase(cell(row, mapping.lastName));
    // A file may carry a surname column beside a combined "Student Name" and no given
    // name of its own — the Kumon roster export does exactly this. Falling back only
    // when BOTH are empty dropped every such row on the floor, so the fallback fires
    // whenever the given name is missing; a surname already read stays authoritative.
    if (!firstName) {
      const combined = cell(row, mapping.fullName);
      if (combined) {
        const split = splitName(combined);
        firstName = split.firstName;
        // The dedicated surname column wins where there is one: the two disagree only
        // through a typo in one of them ("Boomer" against "Gordon Bommer"), and the
        // combined cell's tail is the less reliable of the two.
        if (!lastName) lastName = split.lastName;
      }
    } else if (!lastName && firstName.includes(',')) {
      const split = splitName(firstName);
      firstName = split.firstName;
      lastName = split.lastName;
    }
    if (!firstName) continue;

    const sourceId = cell(row, mapping.sourceId).trim() || null;
    const key = sourceId ? `id:${sourceId}` : `name:${fullNameKey(firstName, lastName)}`;

    // Tall shape: one subject per row, or both in one cell ("M/R"). Wide shape: a flag
    // under each subject column.
    const cellSubjects = canonicalSubjects(cell(row, mapping.subject));
    const wideSubjects = (mapping.subjectColumns ?? [])
      .filter((s) => isAffirmative(cell(row, s.column)))
      .map((s) => s.subject);
    const minutesRaw = cell(row, mapping.expectedMinutes);
    const minutes = minutesRaw && !Number.isNaN(Number(minutesRaw)) ? Number(minutesRaw) : null;
    // The primary guardian is the first block that actually carries a contact. A
    // father's column set is often blank where the mother's is filled in, and taking
    // the primary block on faith left those students with no guardian at all.
    const guardianBlocks = [
      { name: mapping.guardianName, phone: mapping.guardianPhone },
      ...(mapping.extraGuardians ?? []),
    ];
    let guardianName: string | null = null;
    let guardianPhone: string | null = null;
    for (const block of guardianBlocks) {
      const name = cell(row, block.name).trim() || null;
      const rawPhone = cell(row, block.phone).trim();
      const phone = rawPhone ? normalizePhone(rawPhone) || null : null;
      // A phone is what the system actually needs to reach someone, so a block is
      // only preferred once it has one; a name-only block is a fallback.
      if (phone) {
        guardianName = name ?? guardianName;
        guardianPhone = phone;
        break;
      }
      if (name && !guardianName) guardianName = name;
    }
    const statusCell = cell(row, mapping.status);
    const releaseCell = cell(row, mapping.releaseMode);

    const rowSubjects = [...cellSubjects, ...wideSubjects.filter((s) => !cellSubjects.includes(s))];

    // Class days. A day counts when its flag is ticked, and also when it carries an
    // arrival time but no flag — "Flex/Monthly" sits in the time column with nothing
    // beside it, and dropping it would lose the only thing the file said about that
    // child's week.
    //
    // Some files have one column per day and write the time straight into it ("4:00",
    // "4PM", "6:30 Zoom"). With no separate time column, a flag cell that is not a tick
    // is that day's time.
    const rowSchedule = mapping.dayColumns
      ? mapping.dayColumns.flatMap((day) => {
          const flag = cell(row, day.flagColumn).trim();
          const timeText =
            day.timeColumn === undefined && !isAffirmative(flag)
              ? flag
              : cell(row, day.timeColumn).trim();
          if (!isAffirmative(flag) && !timeText) return [];
          // "4:00 digital" is a time with a remark: the time is read from the front, and
          // the whole text kept as the note below.
          const exact = timeText ? parseScheduleTime(timeText) : null;
          const startsAt = exact ?? (timeText ? parseScheduleTime(timeText.split(/\s+/)[0] ?? '') : null);
          return [{
            weekday: day.weekday,
            startsAt,
            // Text that is not purely a clock time is kept verbatim for the review screen.
            note: timeText && exact === null ? timeText : null,
          }];
        })
      : null;

    const existing = groups.get(key);
    if (existing) {
      for (const s of rowSubjects) if (!existing.subjects.includes(s)) existing.subjects.push(s);
      // Several rows for one student (one per subject) repeat the same week; merge by
      // weekday so the days union rather than duplicate.
      if (rowSchedule) {
        const merged = existing.schedule ?? [];
        for (const slot of rowSchedule) {
          const already = merged.find((m) => m.weekday === slot.weekday);
          if (!already) merged.push(slot);
          else if (already.startsAt === null && slot.startsAt !== null) {
            already.startsAt = slot.startsAt;
            already.note = slot.note;
          }
        }
        existing.schedule = merged;
      }
      existing.rowNumbers.push(i + 1);
      if (minutes !== null) existing.expectedMinutes = Math.max(existing.expectedMinutes ?? 0, minutes);
      if (guardianName && !existing.guardianName) existing.guardianName = guardianName;
      if (guardianPhone && !existing.guardianPhone) existing.guardianPhone = guardianPhone;
      if (statusCell) existing.status = normalizeStatus(statusCell);
      if (releaseCell) existing.releaseMode = normalizeReleaseMode(releaseCell) ?? existing.releaseMode;
      continue;
    }

    groups.set(key, {
      sourceId,
      firstName,
      lastName,
      lastInitial: lastInitialOf(lastName) || firstName.slice(0, 1).toUpperCase(),
      subjects: [...rowSubjects],
      expectedMinutes: minutes,
      status: statusCell ? normalizeStatus(statusCell) : 'active',
      releaseMode: releaseCell ? normalizeReleaseMode(releaseCell) : null,
      guardianName,
      guardianPhone,
      schedule: rowSchedule,
      rowNumbers: [i + 1],
    });
  }

  // Sorting subjects is what makes the diff stable — otherwise the order rows happen
  // to appear in the file would flip the array and every re-import would read "updated".
  for (const candidate of groups.values()) {
    candidate.subjects.sort();
    // Same reason as subjects: a stable order is what stops a re-import reading as a
    // change because the file happened to list the days differently.
    candidate.schedule?.sort((a, b) => a.weekday - b.weekday);
  }

  return { candidates: [...groups.values()], warnings };
}

type ScheduleSlotish = { weekday: number; startsAt: string | null };

/** "Mon 5:00 PM, Thu" — the week in one line, for the review screen. */
function describeSchedule(slots: ScheduleSlotish[]): string {
  if (slots.length === 0) return '—';
  return [...slots]
    .sort((a, b) => a.weekday - b.weekday)
    .map((s) => {
      const time = formatScheduleTime(s.startsAt);
      return time ? `${weekdayShortName(s.weekday)} ${time}` : weekdayShortName(s.weekday);
    })
    .join(', ');
}

function schedulesEqual(a: ScheduleSlotish[], b: ScheduleSlotish[]): boolean {
  if (a.length !== b.length) return false;
  const key = (s: ScheduleSlotish) => `${s.weekday}|${s.startsAt ?? ''}`;
  const x = a.map(key).sort();
  const y = b.map(key).sort();
  return x.every((v, i) => v === y[i]);
}

function subjectsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

/**
 * Builds the review plan: which rows are new, updated, unchanged, or genuinely
 * ambiguous. Matching cascade, strongest first:
 *   1. source id from the file, recorded on a previous import
 *   2. normalised full name, recorded on a previous import
 *   3. exactly one active student with that first name + last initial
 *   4. otherwise new
 * Two students sharing "Emma S." are never silently merged; they surface as ambiguous.
 */
export async function analyzeImport(
  centreId: string,
  fileBuffer: Buffer,
  db: Db = defaultDb,
): Promise<ImportPlan> {
  const rows = parseSpreadsheet(fileBuffer);
  if (rows.length === 0) throw new Error('That file has no rows in it.');

  const headerRowIndex = detectHeaderRow(rows);
  const headers = rows[headerRowIndex] ?? [];
  const mapping = matchColumns(headers);

  if (mapping.firstName === undefined && mapping.fullName === undefined) {
    throw new Error(
      'No name column found. The file needs a "First Name"/"Last Name" pair or a single "Name" column.',
    );
  }

  const { candidates } = groupRows(rows, mapping, headerRowIndex);

  const existingStudents = await db
    .select({
      id: studentT.id,
      firstName: studentT.firstName,
      lastInitial: studentT.lastInitial,
      subjects: studentT.subjects,
      expectedMinutes: studentT.expectedMinutes,
      status: studentT.status,
      releaseMode: studentT.releaseMode,
    })
    .from(studentT)
    .where(eq(studentT.centreId, centreId));

  const [centreRow] = await db.select().from(centreT).where(eq(centreT.id, centreId)).limit(1);
  const times = centreRow ? subjectTimesOf(centreRow) : DEFAULT_SUBJECT_TIMES;

  const keys = await db
    .select({
      studentId: studentImportKey.studentId,
      keyKind: studentImportKey.keyKind,
      keyValue: studentImportKey.keyValue,
    })
    .from(studentImportKey)
    .where(eq(studentImportKey.centreId, centreId));

  const bySourceId = new Map<string, string>();
  const byFullName = new Map<string, string>();
  for (const k of keys) {
    if (k.keyKind === 'source_id') bySourceId.set(k.keyValue, k.studentId);
    if (k.keyKind === 'full_name') byFullName.set(k.keyValue, k.studentId);
  }

  const byId = new Map(existingStudents.map((s) => [s.id, s]));
  const byNameInitial = new Map<string, typeof existingStudents>();
  for (const s of existingStudents) {
    const key = `${s.firstName.toLowerCase()}|${s.lastInitial.toLowerCase()}`;
    const list = byNameInitial.get(key) ?? [];
    list.push(s);
    byNameInitial.set(key, list);
  }

  const guardianRows =
    existingStudents.length > 0
      ? await db
          .select({
            studentId: studentGuardian.studentId,
            name: guardianT.name,
            phone: guardianT.phone,
          })
          .from(studentGuardian)
          .innerJoin(guardianT, eq(guardianT.id, studentGuardian.guardianId))
          .where(
            and(
              eq(studentGuardian.isPrimary, true),
              inArray(
                studentGuardian.studentId,
                existingStudents.map((s) => s.id),
              ),
            ),
          )
      : [];
  const guardianByStudent = new Map(guardianRows.map((g) => [g.studentId, g]));

  const scheduleRows =
    existingStudents.length > 0
      ? await db
          .select({
            studentId: studentSchedule.studentId,
            weekday: studentSchedule.weekday,
            startsAt: studentSchedule.startsAt,
          })
          .from(studentSchedule)
          .where(
            inArray(
              studentSchedule.studentId,
              existingStudents.map((s) => s.id),
            ),
          )
      : [];
  const scheduleByStudent = new Map<string, { weekday: number; startsAt: string | null }[]>();
  for (const row of scheduleRows) {
    const list = scheduleByStudent.get(row.studentId) ?? [];
    list.push({ weekday: row.weekday, startsAt: row.startsAt ?? null });
    scheduleByStudent.set(row.studentId, list);
  }

  const items: ImportItem[] = candidates.map((candidate) => {
    const warnings: string[] = [];
    let matchedId: string | null = null;
    let ambiguousOptions: { id: string; label: string }[] | undefined;

    if (candidate.sourceId && bySourceId.has(candidate.sourceId)) {
      matchedId = bySourceId.get(candidate.sourceId)!;
    } else {
      const nameKey = fullNameKey(candidate.firstName, candidate.lastName);
      if (byFullName.has(nameKey)) {
        matchedId = byFullName.get(nameKey)!;
      } else {
        const key = `${candidate.firstName.toLowerCase()}|${candidate.lastInitial.toLowerCase()}`;
        const possible = byNameInitial.get(key) ?? [];
        if (possible.length === 1) {
          matchedId = possible[0]!.id;
          warnings.push('Matched on first name and last initial.');
        } else if (possible.length > 1) {
          ambiguousOptions = possible.map((p) => ({
            id: p.id,
            label: `${p.firstName} ${p.lastInitial}. · ${(p.subjects ?? []).join(', ') || 'no subjects'}`,
          }));
        }
      }
    }

    if (!candidate.lastName) warnings.push('No surname in the file; matching is less certain.');

    if (ambiguousOptions) {
      return {
        action: 'ambiguous',
        matchedStudentId: null,
        candidate,
        changes: [],
        options: ambiguousOptions,
        warnings,
      };
    }

    if (!matchedId) {
      return { action: 'new', matchedStudentId: null, candidate, changes: [], warnings };
    }

    const existing = byId.get(matchedId);
    if (!existing) {
      return { action: 'new', matchedStudentId: null, candidate, changes: [], warnings };
    }

    const subjects = candidate.subjects.length > 0 ? candidate.subjects : (existing.subjects ?? []);
    // The file's own minutes win. Without them the allowance follows the subject count
    // only when the subjects changed: a student whose time was set by hand — a double
    // session cut to 45 — must not be reset to the default by re-importing the roster.
    const expected =
      candidate.expectedMinutes ??
      (subjectsEqual(existing.subjects ?? [], subjects)
        ? existing.expectedMinutes
        : expectedMinutesFor(subjects, times));
    const guardian = guardianByStudent.get(matchedId);

    const changes: { field: string; from: string; to: string }[] = [];
    if (existing.firstName !== candidate.firstName) {
      changes.push({ field: 'First name', from: existing.firstName, to: candidate.firstName });
    }
    if (existing.lastInitial !== candidate.lastInitial) {
      changes.push({ field: 'Last initial', from: existing.lastInitial, to: candidate.lastInitial });
    }
    if (!subjectsEqual(existing.subjects ?? [], subjects)) {
      changes.push({
        field: 'Subjects',
        from: (existing.subjects ?? []).join(', '),
        to: subjects.join(', '),
      });
    }
    // Reported whether the figure came from the file or was derived from the subject
    // count. Guarding this on an explicit minutes column meant a student who gained a
    // subject showed "Subjects Math → Math, Reading" and nothing else, then committed
    // with their old 30-minute allowance intact — and a roster whose only staleness was
    // the allowance reported as 'unchanged'.
    if (existing.expectedMinutes !== expected) {
      changes.push({
        field: 'Expected minutes',
        from: String(existing.expectedMinutes),
        to: String(expected),
      });
    }
    if (existing.status !== candidate.status) {
      changes.push({ field: 'Status', from: existing.status, to: candidate.status });
    }
    if (candidate.releaseMode && existing.releaseMode !== candidate.releaseMode) {
      changes.push({ field: 'Release', from: existing.releaseMode, to: candidate.releaseMode });
    }
    if (candidate.guardianName && guardian?.name !== candidate.guardianName) {
      changes.push({ field: 'Guardian', from: guardian?.name ?? '—', to: candidate.guardianName });
    }
    if (candidate.guardianPhone && normalizePhone(guardian?.phone ?? '') !== candidate.guardianPhone) {
      changes.push({ field: 'Guardian phone', from: guardian?.phone ?? '—', to: candidate.guardianPhone });
    }
    // A file with no day columns says nothing about the week, which is different from
    // saying the week is empty: only a file that HAS them can change a schedule.
    if (candidate.schedule) {
      const current = scheduleByStudent.get(matchedId) ?? [];
      if (!schedulesEqual(current, candidate.schedule)) {
        changes.push({
          field: 'Schedule',
          from: describeSchedule(current),
          to: describeSchedule(candidate.schedule),
        });
      }
    }

    return {
      action: changes.length > 0 ? 'updated' : 'unchanged',
      matchedStudentId: matchedId,
      candidate,
      changes,
      resolvedExpectedMinutes: expected,
      warnings,
    };
  });

  const counts = {
    new: items.filter((i) => i.action === 'new').length,
    updated: items.filter((i) => i.action === 'updated').length,
    unchanged: items.filter((i) => i.action === 'unchanged').length,
    ambiguous: items.filter((i) => i.action === 'ambiguous').length,
  };

  const mappedColumns = new Set<number>(
    Object.values(mapping).filter((v): v is number => typeof v === 'number'),
  );
  for (const s of mapping.subjectColumns ?? []) mappedColumns.add(s.column);
  for (const d of mapping.dayColumns ?? []) {
    mappedColumns.add(d.flagColumn);
    if (d.timeColumn !== undefined) mappedColumns.add(d.timeColumn);
  }
  for (const g of mapping.extraGuardians ?? []) {
    if (g.name !== undefined) mappedColumns.add(g.name);
    if (g.phone !== undefined) mappedColumns.add(g.phone);
  }
  const unmappedHeaders = headers.filter((h, i) => h !== '' && !mappedColumns.has(i));

  return { headerRowIndex, headers, mapping, unmappedHeaders, items, counts };
}
