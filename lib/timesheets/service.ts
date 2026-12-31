import 'server-only';
import { readPdf } from './pdf-store';
import { and, asc, desc, eq, inArray, isNull, max } from 'drizzle-orm';
import { db } from '@/db';
import {
  centre as centreT,
  ksisAlias,
  ksisChange,
  ksisStudent,
  timesheetRow,
  timesheetRowVersion,
  timesheetUnmatched,
  timesheetUpload,
} from '@/db/schema';
import type { TimesheetRow, TimesheetUpload } from '@/db/schema';
import { alignReadings } from './align';
import { centreUnsureNote, isCentreUnsureNote, placePage, type CentreOption } from './centre-name';
import { classifyRow, flagDuplicates, type Aliases, type RowFields, type ShortlistEntry } from './classify';
import { daysApart, guessFromComments, guessFromKsis } from './page-date';
import { extractPage, splitPdf, timesheetCheckModel, timesheetModel, type ExtractedPage, type ExtractedRow } from './extract';
import { nameSimilarity, normaliseName, type RosterStudent } from './match';
import { parseLevelSheet, parseMarks, percentReadings, type Subject } from './notation';
import type { EntryInput, EntryPlan } from './plan';
import { sheetExtras, type ExtrasRecord } from './extras';
import type { NoteDecision } from './instruct';

/** Pages read at once. Enough to finish a day's scan in one page's time, no more. */
const CONCURRENCY = 4;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Exec = typeof db | Tx;

// ─── Lookups ─────────────────────────────────────────────────────────────────────

export async function loadRoster(centreId: string): Promise<RosterStudent[]> {
  const rows = await db.select().from(ksisStudent).where(eq(ksisStudent.centreId, centreId));
  return rows.map((r) => ({ studentGuid: r.studentGuid, studentId: r.studentId, name: r.name, subjects: r.subjects as RosterStudent['subjects'] }));
}

export async function loadAliases(centreId: string): Promise<Aliases> {
  const rows = await db.select({ written: ksisAlias.written, guid: ksisAlias.studentGuid }).from(ksisAlias).where(eq(ksisAlias.centreId, centreId));
  return new Map(rows.filter((r) => r.guid !== NON_STUDENT && !r.guid.startsWith(OTHER_CENTRE)).map((r) => [r.written, r.guid]));
}

/**
 * The instructor's list of students who come to the centre but are not in KSIS. Kept
 * in the same table as remembered spellings, marked with an empty student id.
 */
const NON_STUDENT = '';

export async function loadNonStudents(centreId: string): Promise<string[]> {
  const rows = await db
    .select({ name: ksisAlias.studentName })
    .from(ksisAlias)
    .where(and(eq(ksisAlias.centreId, centreId), eq(ksisAlias.studentGuid, NON_STUDENT)));
  return rows.map((r) => r.name).sort();
}

/** Replaces the list (one name per line; anything after a space-separated "M"/"R" is ignored), then re-checks waiting rows. */
export async function saveNonStudents(centreId: string, text: string, actor: string): Promise<number> {
  const names = [
    ...new Set(
      text
        .split(/\n/)
        .map((l) => l.replace(/\b(M|R)(\s*,\s*(M|R))?\s*$/i, '').trim())
        .filter((l) => normaliseName(l)),
    ),
  ];
  await db.transaction(async (tx) => {
    await tx.delete(ksisAlias).where(and(eq(ksisAlias.centreId, centreId), eq(ksisAlias.studentGuid, NON_STUDENT)));
    if (names.length) {
      await tx
        .insert(ksisAlias)
        .values(names.map((n) => ({ centreId, written: `~${normaliseName(n)}`, studentGuid: NON_STUDENT, studentName: n, createdBy: actor })))
        .onConflictDoNothing();
    }
  });
  await recheckWaiting(centreId, true);
  return names.length;
}

// ─── Students who belong to another centre, and nicknames ───────────────────────

/**
 * Students who come to this centre but are in another centre's KSIS (a Mason student
 * who sometimes works at Liberty). Their rows are moved to that centre and entered into
 * its KSIS. Stored beside the not-in-KSIS list, with "centre:<id>" as the student id.
 */
const OTHER_CENTRE = 'centre:';

export type Transfer = { name: string; centreId: string };

export async function loadTransfers(centreId: string): Promise<Transfer[]> {
  const rows = await db.select({ name: ksisAlias.studentName, guid: ksisAlias.studentGuid }).from(ksisAlias).where(eq(ksisAlias.centreId, centreId));
  return rows
    .filter((r) => r.guid.startsWith(OTHER_CENTRE))
    .map((r) => ({ name: r.name, centreId: r.guid.slice(OTHER_CENTRE.length) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Replaces the list of students who belong to `targetCentreId`, then moves any of their rows already read. */
export async function saveTransfers(centreId: string, targetCentreId: string, text: string, actor: string): Promise<{ saved: number; moved: number }> {
  if (targetCentreId === centreId) throw new Error('Choose the other centre.');
  const [target] = await db.select({ id: centreT.id }).from(centreT).where(eq(centreT.id, targetCentreId));
  if (!target) throw new Error('That centre does not exist.');
  const names = [...new Set(text.split(/\n/).map((l) => l.trim()).filter((l) => normaliseName(l)))];
  const guid = `${OTHER_CENTRE}${targetCentreId}`;
  await db.transaction(async (tx) => {
    await tx.delete(ksisAlias).where(and(eq(ksisAlias.centreId, centreId), eq(ksisAlias.studentGuid, guid)));
    if (names.length) {
      await tx
        .insert(ksisAlias)
        .values(names.map((n) => ({ centreId, written: `>${targetCentreId.slice(0, 8)}:${normaliseName(n)}`, studentGuid: guid, studentName: n, createdBy: actor })))
        .onConflictDoNothing();
    }
  });
  const moved = await applyTransfers(centreId, actor);
  return { saved: names.length, moved: moved.count };
}

/**
 * Nicknames: "Liam = William" means a sheet that says Liam is the KSIS student William.
 * Saved as remembered spellings, so matching treats them exactly like a spelling the
 * instructor corrected once.
 */
const NICKNAME_BY = 'nickname';

export async function loadNicknames(centreId: string): Promise<string[]> {
  const rows = await db.select().from(ksisAlias).where(eq(ksisAlias.centreId, centreId));
  return rows
    .filter((r) => r.createdBy.startsWith(NICKNAME_BY))
    .map((r) => `${r.createdBy.slice(NICKNAME_BY.length + 1) || r.written} = ${r.studentName}`)
    .sort();
}

export async function saveNicknames(centreId: string, text: string, actor: string): Promise<{ saved: number; problems: string[] }> {
  const roster = await loadRoster(centreId);
  const problems: string[] = [];
  const pairs: { nick: string; guid: string; name: string }[] = [];
  for (const line of text.split(/\n/)) {
    if (!line.trim()) continue;
    const m = /^(.+?)\s*(?:=|→|->|goes by|is)\s*(.+)$/i.exec(line.trim());
    if (!m) {
      problems.push(`"${line.trim()}" — write it as Nickname = KSIS name`);
      continue;
    }
    let [, a, b] = m as unknown as [string, string, string];
    // "William goes by Liam" puts the KSIS name first.
    if (/goes by/i.test(line)) [a, b] = [b, a];
    const want = normaliseName(b);
    const words = want.split(' ');
    const hits = roster.filter((s) => {
      const n = normaliseName(s.name);
      return n === want || nameSimilarity(b, s.name) >= 0.9 || words.every((w) => n.split(' ').includes(w));
    });
    if (hits.length !== 1) {
      problems.push(hits.length ? `"${b}" could be ${hits.map((h) => h.name).join(' or ')} — write the full KSIS name` : `No KSIS student called "${b}"`);
      continue;
    }
    pairs.push({ nick: a.trim(), guid: hits[0]!.studentGuid, name: hits[0]!.name });
  }
  await db.transaction(async (tx) => {
    const old = await tx.select().from(ksisAlias).where(eq(ksisAlias.centreId, centreId));
    for (const r of old.filter((r) => r.createdBy.startsWith(NICKNAME_BY))) {
      await tx.delete(ksisAlias).where(and(eq(ksisAlias.centreId, centreId), eq(ksisAlias.written, r.written)));
    }
    for (const p of pairs) {
      await tx
        .insert(ksisAlias)
        .values({ centreId, written: normaliseName(p.nick), studentGuid: p.guid, studentName: p.name, createdBy: `${NICKNAME_BY}:${p.nick}` })
        .onConflictDoUpdate({ target: [ksisAlias.centreId, ksisAlias.written], set: { studentGuid: p.guid, studentName: p.name, createdBy: `${NICKNAME_BY}:${p.nick}` } });
    }
  });
  await recheckWaiting(centreId, true);
  void actor;
  return { saved: pairs.length, problems };
}

/**
 * Moves rows written for another centre's students to that centre: a copy of the row
 * goes into a scan at the other centre (same PDF), is matched against that centre's
 * KSIS students, and is entered by its own KSIS session; the original is set aside
 * here with a note. Returns how many moved and which centres received rows.
 */
export async function applyTransfers(centreId: string, actor = 'CenterLine'): Promise<{ count: number; centres: string[] }> {
  const transfers = await loadTransfers(centreId);
  if (!transfers.length) return { count: 0, centres: [] };
  const roster = await loadRoster(centreId);
  const rows = await db
    .select()
    .from(timesheetRow)
    .where(and(eq(timesheetRow.centreId, centreId), inArray(timesheetRow.status, ['needs_review', 'unmatched', 'ready'])));
  const centres = new Set<string>();
  let count = 0;
  for (const row of rows) {
    if (row.chosenGuid) continue;
    const raw = row.raw as ExtractedRow;
    const second = row.secondRead as ExtractedRow | null;
    const names = [raw.name, second?.name].filter((x): x is string => !!x && !!normaliseName(x));
    const t = transfers.find((tr) => names.some((w) => nameSimilarity(w, tr.name) >= 0.8));
    if (!t) continue;
    if (roster.some((s) => names.some((w) => nameSimilarity(w, s.name) >= 0.95))) continue;
    await moveRow(row, t.centreId, actor);
    centres.add(t.centreId);
    count++;
  }
  return { count, centres: [...centres] };
}

/**
 * The scan at another centre that holds rows from `upload`, made the first time it is
 * needed: the same PDF, named "From <centre> (<id>): <file>". Rows moved by the
 * other-centre list and pages of a combined scan share it.
 */
async function siblingUpload(
  ex: Exec,
  upload: TimesheetUpload,
  fromName: string,
  targetCentreId: string,
  uploadedBy: string | null,
  fresh: { datesWritten?: string[]; pageCount?: number } = {},
): Promise<string | null> {
  const fileName = `From ${fromName} (${upload.id.slice(0, 8)}): ${upload.fileName}`;
  const [found] = await ex
    .select({ id: timesheetUpload.id })
    .from(timesheetUpload)
    .where(and(eq(timesheetUpload.centreId, targetCentreId), eq(timesheetUpload.fileName, fileName)));
  if (found) return found.id;
  const [made] = await ex
    .insert(timesheetUpload)
    .values({
      centreId: targetCentreId,
      uploadedBy,
      fileName,
      pdf: upload.pdf,
      pageCount: fresh.pageCount ?? upload.pageCount,
      classDate: upload.classDate,
      datesWritten: fresh.datesWritten ?? upload.datesWritten,
      model: upload.model,
      status: 'done',
    })
    .returning({ id: timesheetUpload.id });
  return made?.id ?? null;
}

async function moveRow(row: TimesheetRow, targetCentreId: string, actor: string) {
  const [[src], [dst], [upload]] = await Promise.all([
    db.select({ name: centreT.name }).from(centreT).where(eq(centreT.id, row.centreId)),
    db.select({ name: centreT.name }).from(centreT).where(eq(centreT.id, targetCentreId)),
    db.select().from(timesheetUpload).where(eq(timesheetUpload.id, row.uploadId)),
  ]);
  if (!src || !dst || !upload) return;
  const destId = await siblingUpload(db, upload, src.name, targetCentreId, null);
  if (!destId) return;
  const [copy] = await db
    .insert(timesheetRow)
    .values({
      uploadId: destId,
      centreId: targetCentreId,
      page: row.page,
      line: row.line,
      raw: row.raw,
      secondRead: row.secondRead,
      classDate: row.classDate ?? upload.classDate,
      subject: row.subject,
      levelSheet: row.levelSheet,
      marks: row.marks,
      allPerfect: row.allPerfect,
      time: row.time,
      status: 'needs_review',
    })
    .returning();
  if (copy) await reclassify(copy, {}, 'moved', `Moved here from ${src.name}: this student is in ${dst.name}'s KSIS`, actor);
  const [setAside] = await db
    .update(timesheetRow)
    .set({ status: 'ignored', issues: [`Moved to ${dst.name}: this student is in ${dst.name}'s KSIS, so it is entered there`], ksisPlan: null, updatedAt: new Date() })
    .where(eq(timesheetRow.id, row.id))
    .returning();
  if (setAside) {
    await syncUnmatched(setAside);
    await addVersion(db, setAside, 'moved', `Moved to ${dst.name}`, actor);
  }
}

/**
 * What the instructor has corrected in earlier readings at this centre — level-sheets
 * and marks typed over what the reader saw — as short lines for the next reading.
 */
export async function readingHints(centreId: string, limit = 25): Promise<string> {
  const rows = await db
    .select({ raw: timesheetRow.raw, levelSheet: timesheetRow.levelSheet, marks: timesheetRow.marks, secondRead: timesheetRow.secondRead, targetDate: timesheetRow.targetDate })
    .from(timesheetRow)
    .where(eq(timesheetRow.centreId, centreId))
    .orderBy(desc(timesheetRow.updatedAt))
    .limit(2000);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    // A carried-over remainder (no second reading, pinned to a day) is not a correction.
    if (!r.secondRead && r.targetDate) continue;
    const raw = r.raw as ExtractedRow;
    const parts: string[] = [];
    if (r.levelSheet && r.levelSheet.replace(/\s/g, '') !== raw.levelSheet.replace(/\s/g, '')) parts.push(`level-sheet read "${raw.levelSheet}" was ${r.levelSheet}`);
    if (r.marks && r.marks.replace(/\s/g, '') !== raw.marks.replace(/\s/g, '')) parts.push(`marks read "${raw.marks}" were ${r.marks}`);
    if (!parts.length) continue;
    const line = `- ${parts.join('; ')}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
    if (lines.length >= limit) break;
  }
  return lines.join('\n');
}

/** "12/2/26" -> "2026-12-02". Null when it is not a date. */
export function parseWrittenDate(s: string, fallbackYear: number): string | null {
  const m = /^\s*(\d{1,2})\s*[/.-]\s*(\d{1,2})(?:\s*[/.-]\s*(\d{2,4}))?\s*$/.exec(s);
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  let year = m[3] ? Number(m[3]) : fallbackYear;
  if (year < 100) year += 2000;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function fieldsOf(row: Pick<TimesheetRow, 'raw' | 'levelSheet' | 'marks' | 'subject' | 'allPerfect'>): RowFields {
  const raw = row.raw as ExtractedRow;
  return {
    name: raw.name,
    subject: row.subject ?? raw.subject,
    levelSheet: row.levelSheet ?? raw.levelSheet,
    marks: row.marks ?? raw.marks,
    allPerfect: row.allPerfect,
    unclear: raw.unclear,
    levelSheetCorrected: raw.levelSheetCorrected,
    struckThrough: raw.nameStruckThrough ?? false,
  };
}

/**
 * The second reading of a row, with the instructor's corrections laid over it: once a
 * person has typed the marks, a machine's other opinion of them no longer counts.
 */
export function secondFieldsOf(row: Pick<TimesheetRow, 'secondRead' | 'levelSheet' | 'marks' | 'subject' | 'allPerfect'>): RowFields | null {
  const b = row.secondRead as ExtractedRow | null;
  if (!b) return null;
  return {
    name: b.name,
    subject: row.subject ?? b.subject,
    levelSheet: row.levelSheet ?? b.levelSheet,
    marks: row.marks ?? b.marks,
    allPerfect: row.marks != null ? row.allPerfect : b.marksIsSingleLine,
    unclear: b.unclear,
    levelSheetCorrected: b.levelSheetCorrected,
    struckThrough: b.nameStruckThrough ?? false,
  };
}

// ─── Version history ─────────────────────────────────────────────────────────────

export type RowSnapshot = {
  status: string;
  chosenGuid: string | null;
  studentGuid: string | null;
  studentName: string | null;
  subject: string | null;
  levelSheet: string;
  marks: string;
  allPerfect: boolean;
  targetDate: string | null;
  allowPartial: boolean;
  issues: string[];
  warnings: string[];
  /** What the instructor had typed over the readings at this version (null = nothing). */
  overrides?: { subject: string | null; levelSheet: string | null; marks: string | null };
};

export function snapshotOf(row: TimesheetRow): RowSnapshot {
  const f = fieldsOf(row);
  return {
    status: row.status,
    chosenGuid: row.chosenGuid,
    studentGuid: row.studentGuid,
    studentName: row.studentName,
    subject: row.subject,
    levelSheet: f.levelSheet,
    marks: f.marks,
    allPerfect: row.allPerfect,
    targetDate: row.targetDate,
    allowPartial: row.allowPartial,
    issues: row.issues as string[],
    warnings: row.warnings as string[],
    overrides: { subject: row.subject, levelSheet: row.levelSheet, marks: row.marks },
  };
}

async function addVersion(ex: Exec, row: TimesheetRow, action: string, summary: string, actor: string) {
  const [last] = await ex.select({ v: max(timesheetRowVersion.version) }).from(timesheetRowVersion).where(eq(timesheetRowVersion.rowId, row.id));
  await ex.insert(timesheetRowVersion).values({
    rowId: row.id,
    centreId: row.centreId,
    version: (last?.v ?? 0) + 1,
    action,
    summary,
    actor,
    snapshot: snapshotOf(row),
  });
}

// ─── Reading a scan ──────────────────────────────────────────────────────────────

/** Where a combined scan's pages went, other than the centre it was uploaded at. */
export type RoutedPages = { centreId: string; centreName: string; uploadId: string; pages: number[] };

/**
 * Reads every page of an upload and stores one row per handwritten line, classified.
 * A page that fails is reported on the upload; the others still land.
 *
 * `centres`: every centre the uploader works in (lib/auth/centre-access.ts), when more
 * than one. Then one scan may hold both centres' sheets, and each page goes to the
 * centre named at its top: its rows are matched against that centre's KSIS students
 * and filed under a scan at that centre (same PDF), where that centre's own KSIS
 * session enters them. A page whose centre cannot be told stays here, held with a note.
 */
export async function processUpload(uploadId: string, opts: { centres?: CentreOption[] } = {}): Promise<{ routed: RoutedPages[] }> {
  const [upload] = await db.select().from(timesheetUpload).where(eq(timesheetUpload.id, uploadId));
  if (!upload) throw new Error('Upload not found');
  const [own] = await db.select({ id: centreT.id, name: centreT.name }).from(centreT).where(eq(centreT.id, upload.centreId));
  const uploadCentre: CentreOption = own ?? { id: upload.centreId, name: 'this centre' };
  // Only centres the uploader really has, and always including this one.
  const centres = opts.centres && opts.centres.some((c) => c.id === upload.centreId) ? opts.centres : [uploadCentre];

  const pages = await splitPdf(readPdf(upload.pdf));
  const hints = await readingHints(upload.centreId);
  type Usage = { inputTokens: number; outputTokens: number };
  type PageResult = { ok: true; page: ExtractedPage; second: ExtractedPage | null; usage: Usage } | { ok: false; error: string };
  const results: PageResult[] = new Array(pages.length);
  const checkModel = timesheetCheckModel();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, pages.length) }, async () => {
      while (next < pages.length) {
        const i = next++;
        try {
          // Both readings at once. A failed second reading only loses the cross-check.
          const [a, b] = await Promise.all([
            extractPage(pages[i]!, undefined, hints),
            checkModel ? extractPage(pages[i]!, checkModel, hints).catch(() => null) : Promise.resolve(null),
          ]);
          results[i] = {
            ok: true,
            page: a.page,
            second: b?.page ?? null,
            usage: { inputTokens: a.usage.inputTokens + (b?.usage.inputTokens ?? 0), outputTokens: a.usage.outputTokens + (b?.usage.outputTokens ?? 0) },
          };
        } catch (err) {
          results[i] = { ok: false, error: (err as Error).message };
        }
      }
    }),
  );

  // Which centre each page is for, then each of those centres' KSIS students.
  const places = results.map((res) => (res.ok ? placePage([res.page.centreName, res.second?.centreName], uploadCentre, centres) : null));
  // A page with no clear centre name is told apart by its students, so every centre's
  // KSIS students are needed then.
  const anyUnsure = places.some((p) => p?.unsure);
  const used = [
    ...new Set([upload.centreId, ...places.flatMap((p) => (p ? [p.centre.id] : [])), ...(anyUnsure ? centres.map((c) => c.id) : [])]),
  ];
  const lookups = new Map(
    await Promise.all(
      used.map(async (id) => {
        const [roster, aliases, nonStudents] = await Promise.all([loadRoster(id), loadAliases(id), loadNonStudents(id)]);
        return [id, { roster, aliases, nonStudents }] as const;
      }),
    ),
  );
  // No centre name (or an unclear one): the centre whose KSIS students the page's names
  // match. It must be clear — at least two students found, and more than twice as many
  // as at any other centre — or the page stays with the centre it was uploaded from and
  // waits for a person, as before.
  const placedByStudents = new Map<number, string>();
  places.forEach((p, i) => {
    const res = results[i];
    if (!p?.unsure || !res?.ok) return;
    const rows = res.page.rows.filter((raw) => raw.name.trim());
    const tally = centres
      .map((centre) => {
        const { roster, aliases, nonStudents } = lookups.get(centre.id)!;
        const found = rows.filter((raw) => {
          const base = { raw, secondRead: null, levelSheet: null, marks: null, subject: null, allPerfect: raw.marksIsSingleLine };
          return !!classifyRow(fieldsOf(base), roster, null, aliases, secondFieldsOf(base), nonStudents).studentGuid;
        }).length;
        return { centre, found };
      })
      .sort((a, b) => b.found - a.found);
    const [best, next] = tally;
    if (!best || best.found < 2 || best.found <= 2 * (next?.found ?? 0)) return;
    places[i] = { centre: best.centre, unsure: false, written: p.written };
    placedByStudents.set(
      i,
      `No clear centre name on page ${i + 1}; it was placed at ${best.centre.name} because ${best.found} of its ${rows.length} names are ${best.centre.name}'s KSIS students` +
        (next ? ` (${next.found} at ${next.centre.name}).` : '.'),
    );
  });
  const failed: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  const datesWritten: string[] = [];
  type NewRow = typeof timesheetRow.$inferInsert & { issues: string[]; status: string };
  const toInsert: NewRow[] = [];

  // A page without a readable date takes the nearest dated page's date (the earlier one
  // first): a scan's pages are in order, and the upload day is usually not a class day.
  // A written date is believed only if it is a plausible class day for this scan: at most
  // 45 days before the upload and not after it. A scribbled-over Date box once read as
  // 4/14 on sheets scanned on 12/13 and put a grade on an April row of the Score Card;
  // such a page now takes its neighbours' date instead, like an undated page.
  const uploadedOn = new Date(upload.createdAt).toISOString().slice(0, 10);
  const plausibleDate = (written: string | undefined | null): string | null => {
    if (!written) return null;
    let d = parseWrittenDate(written, Number(uploadedOn.slice(0, 4)));
    // "12/8" read in early January is last December.
    if (d && d > uploadedOn && !/\d{1,2}\D+\d{1,2}\D+\d{2,4}/.test(written)) d = parseWrittenDate(written, Number(uploadedOn.slice(0, 4)) - 1);
    if (!d) return null;
    const daysBefore = (Date.parse(uploadedOn) - Date.parse(d)) / 86_400_000;
    return daysBefore >= -1 && daysBefore <= 45 ? d : null;
  };
  const ownDates = results.map((res) => (res.ok ? (plausibleDate(res.page.dateWritten) ?? plausibleDate(res.second?.dateWritten)) : null));
  // No believable Date box: dates written in the page's Comments column, when at least
  // two rows agree, are the best guess (a page of older work often says "did 11/3").
  const commentGuesses = results.map((res, i) => {
    if (!res.ok || ownDates[i]) return null;
    return guessFromComments(res.page.rows.map((r) => r.comment), uploadedOn);
  });
  const nearestDate = (i: number): string | null => {
    for (let k = 1; k < ownDates.length; k++) {
      if (ownDates[i - k]) return ownDates[i - k]!;
      if (ownDates[i + k]) return ownDates[i + k]!;
    }
    return null;
  };

  results.forEach((res, i) => {
    if (!res.ok) {
      failed.push(`page ${i + 1}: ${res.error}`);
      datesWritten.push('');
      return;
    }
    inputTokens += res.usage.inputTokens;
    outputTokens += res.usage.outputTokens;
    datesWritten.push(res.page.dateWritten);
    // A scan can hold several days; each page is entered against its own date.
    const guess = commentGuesses[i];
    const pageDate = ownDates[i] ?? guess?.date ?? nearestDate(i);
    const dateNote = ownDates[i]
      ? null
      : guess
        ? `Page date estimated as ${guess.date} from the Comments column (${guess.agree} rows agree)${res.page.dateWritten ? `; the Date box said "${res.page.dateWritten}"` : ''}`
        : pageDate
          ? `Page date estimated as ${pageDate} from the next page${res.page.dateWritten ? `; the Date box said "${res.page.dateWritten}"` : ''}; KSIS will confirm it`
          : null;
    const kept = res.page.rows.filter((raw) => raw.name.trim() || raw.levelSheet.trim() || raw.marks.trim());
    const partners = res.second ? alignReadings(kept, res.second.rows) : kept.map(() => null);
    const place = places[i]!;
    const { roster, aliases, nonStudents } = lookups.get(place.centre.id)!;
    const unsure = place.unsure ? centreUnsureNote(place.written, uploadCentre.name) : null;
    kept.forEach((raw, k) => {
      const secondRead = partners[k] ?? null;
      const base = { raw, secondRead, levelSheet: null, marks: null, subject: null, allPerfect: raw.marksIsSingleLine };
      const c = classifyRow(fieldsOf(base), roster, null, aliases, secondFieldsOf(base), nonStudents);
      // A page that might be the other centre's waits for a person, whatever its rows say.
      if (unsure) {
        c.issues = [unsure, ...c.issues];
        if (c.status === 'ready') c.status = 'needs_review';
      }
      const placed = placedByStudents.get(i);
      if (placed) c.warnings = [placed, ...c.warnings];
      if (dateNote) c.warnings = [dateNote, ...c.warnings];
      toInsert.push({
        // Replaced below for pages that belong to another centre.
        uploadId,
        centreId: place.centre.id,
        page: i + 1,
        line: raw.line,
        raw,
        secondRead,
        classDate: pageDate,
        confirm: c.confirm,
        shortlist: c.shortlist,
        allPerfect: raw.marksIsSingleLine,
        subject: c.subject,
        studentGuid: c.studentGuid,
        classId: c.classId,
        studentName: c.studentName,
        status: c.status,
        issues: c.issues,
        warnings: c.warnings,
        candidates: c.candidates,
      });
    });
  });

  // Duplicates are a property of the whole scan, not of one row.
  const dup = toInsert.map((r, idx) => ({
    id: String(idx),
    day: r.classDate ?? upload.classDate,
    studentGuid: r.studentGuid ?? null,
    subject: r.subject ?? null,
    levelSheet: (r.raw as ExtractedRow).levelSheet,
    status: r.status,
    issues: r.issues,
  }));
  flagDuplicates(dup);
  dup.forEach((d, idx) => {
    const target = toInsert[idx]!;
    target.status = d.status;
    target.issues = d.issues;
  });

  const routed: RoutedPages[] = [];
  await db.transaction(async (tx) => {
    // Pages for another centre are filed under a scan at that centre: the same PDF,
    // named after where it came from, so its rows have a home in that centre's lists.
    // Only centres that received rows: a blank page headed "Mason" makes no scan there.
    const receiving = [...new Set(toInsert.map((r) => r.centreId))].filter((id) => id !== upload.centreId);
    for (const centreId of receiving) {
      const target = centres.find((c) => c.id === centreId)!;
      const siblingId = await siblingUpload(tx, upload, uploadCentre.name, centreId, upload.uploadedBy, { datesWritten, pageCount: pages.length });
      if (!siblingId) continue;
      const pageNos = new Set<number>();
      for (const r of toInsert) {
        if (r.centreId !== centreId) continue;
        r.uploadId = siblingId;
        pageNos.add(r.page);
      }
      routed.push({ centreId, centreName: target.name, uploadId: siblingId, pages: [...pageNos].sort((a, b) => a - b) });
    }
    const inserted = toInsert.length ? await tx.insert(timesheetRow).values(toInsert).returning() : [];
    for (const r of inserted) {
      const summary =
        r.centreId === upload.centreId
          ? 'Read from the scan'
          : `Read from a scan uploaded at ${uploadCentre.name}; the page is headed "${places[r.page - 1]?.written ?? ''}"`;
      await addVersion(tx, r, 'read', summary, `Claude (${timesheetModel()})`);
    }
    const unmatched = inserted.filter((r) => r.status === 'unmatched');
    if (unmatched.length) {
      await tx.insert(timesheetUnmatched).values(unmatched.map((r) => unmatchedValues(r, upload.classDate))).onConflictDoNothing();
    }
    await tx
      .update(timesheetUpload)
      .set({
        status: failed.length === pages.length ? 'failed' : 'done',
        error: failed.length ? `Could not read ${failed.join('; ')}` : null,
        pageCount: pages.length,
        datesWritten,
        inputTokens,
        outputTokens,
        model: checkModel ? `${timesheetModel()} + ${checkModel}` : timesheetModel(),
      })
      .where(eq(timesheetUpload.id, uploadId));
  });
  // Another centre's students on this centre's sheet go to that centre.
  for (const id of used) await applyTransfers(id);
  return { routed };
}

function unmatchedValues(r: TimesheetRow, classDate: string) {
  const raw = r.raw as ExtractedRow;
  return {
    centreId: r.centreId,
    uploadId: r.uploadId,
    rowId: r.id,
    writtenName: raw.name,
    subject: r.subject ?? raw.subject,
    levelSheet: r.levelSheet ?? raw.levelSheet,
    time: r.time ?? raw.time,
    marks: r.marks ?? raw.marks,
    classDate,
  };
}

// ─── The instructor's actions ────────────────────────────────────────────────────

export type RowEdit = {
  chosenGuid?: string | null;
  subject?: string | null;
  levelSheet?: string | null;
  marks?: string | null;
  allPerfect?: boolean;
  targetDate?: string | null;
  allowPartial?: boolean;
};

async function getRow(centreId: string, rowId: string): Promise<TimesheetRow> {
  const [row] = await db.select().from(timesheetRow).where(and(eq(timesheetRow.id, rowId), eq(timesheetRow.centreId, centreId)));
  if (!row) throw new Error('Row not found');
  return row;
}

/**
 * Re-runs every check on a row with the given values. A row becomes ready only if the
 * corrected values pass; nobody marks it ready by hand.
 */
async function reclassify(row: TimesheetRow, edit: RowEdit, action: string, summary: string, actor: string): Promise<TimesheetRow> {
  const merged = {
    ...row,
    subject: edit.subject !== undefined ? edit.subject : row.subject,
    levelSheet: edit.levelSheet !== undefined ? edit.levelSheet : row.levelSheet,
    marks: edit.marks !== undefined ? edit.marks : row.marks,
    allPerfect: edit.allPerfect ?? row.allPerfect,
    chosenGuid: edit.chosenGuid !== undefined ? edit.chosenGuid : row.chosenGuid,
  };
  const [roster, aliases, nonStudents] = await Promise.all([loadRoster(row.centreId), loadAliases(row.centreId), loadNonStudents(row.centreId)]);
  const c = classifyRow(fieldsOf(merged), roster, merged.chosenGuid, aliases, secondFieldsOf(merged), nonStudents);

  const siblings = await db
    .select()
    .from(timesheetRow)
    .where(and(eq(timesheetRow.uploadId, row.uploadId), inArray(timesheetRow.status, ['ready', 'needs_review', 'entered', 'already_entered'])));
  // "Centre not clear" stays until a person changes the row: an automatic re-check
  // cannot tell whose sheet it is any better than the first reading could.
  const kept = Object.keys(edit).length === 0 ? (row.issues as string[]).filter(isCentreUnsureNote) : [];
  const status = kept.length && c.status === 'ready' ? 'needs_review' : c.status;
  const me = { id: row.id, day: row.classDate ?? '', studentGuid: c.studentGuid, subject: c.subject as string | null, levelSheet: fieldsOf(merged).levelSheet, status: status as string, issues: [...kept, ...c.issues] };
  flagDuplicates([
    me,
    ...siblings
      .filter((s) => s.id !== row.id)
      .map((s) => ({ id: s.id, day: s.classDate ?? '', studentGuid: s.studentGuid, subject: s.subject, levelSheet: fieldsOf(s).levelSheet, status: s.status, issues: [] as string[] })),
  ]);

  const [updated] = await db
    .update(timesheetRow)
    .set({
      subject: c.subject,
      levelSheet: merged.levelSheet,
      marks: merged.marks,
      allPerfect: merged.allPerfect,
      chosenGuid: merged.chosenGuid,
      studentGuid: c.studentGuid,
      classId: c.classId,
      studentName: c.studentName,
      status: me.status,
      issues: me.issues,
      warnings: c.warnings,
      confirm: c.confirm,
      shortlist: c.shortlist,
      candidates: c.candidates.length ? c.candidates : row.candidates,
      targetDate: edit.targetDate !== undefined ? edit.targetDate : row.targetDate,
      // A confirmation of "short, as written" is about these marks; new marks need a new one.
      allowPartial: edit.allowPartial ?? (edit.marks !== undefined && edit.marks !== row.marks ? false : row.allowPartial),
      ksisPlan: null,
      updatedAt: new Date(),
    })
    .where(eq(timesheetRow.id, row.id))
    .returning();
  if (!updated) throw new Error('Row not found');
  await syncUnmatched(updated);
  await addVersion(db, updated, action, summary, actor);
  return updated;
}

async function syncUnmatched(row: TimesheetRow) {
  if (row.status === 'unmatched') {
    const [upload] = await db.select({ classDate: timesheetUpload.classDate }).from(timesheetUpload).where(eq(timesheetUpload.id, row.uploadId));
    if (upload) await db.insert(timesheetUnmatched).values(unmatchedValues(row, upload.classDate)).onConflictDoNothing();
  } else {
    await db.delete(timesheetUnmatched).where(eq(timesheetUnmatched.rowId, row.id));
  }
}

function describeEdit(row: TimesheetRow, edit: RowEdit, studentName: string | null): string {
  const f = fieldsOf(row);
  const parts: string[] = [];
  if (edit.chosenGuid !== undefined && edit.chosenGuid !== row.chosenGuid) parts.push(edit.chosenGuid ? `student → ${studentName ?? edit.chosenGuid}` : 'student → match by name');
  if (edit.subject !== undefined && edit.subject !== (row.subject ?? '')) parts.push(`subject → ${edit.subject ?? '?'}`);
  if (edit.levelSheet !== undefined && edit.levelSheet !== f.levelSheet) parts.push(`level-sheet ${f.levelSheet || '—'} → ${edit.levelSheet ?? '—'}`);
  if (edit.marks !== undefined && edit.marks !== f.marks) parts.push(`marks ${f.marks || '—'} → ${edit.marks ?? '—'}`);
  if (edit.allPerfect !== undefined && edit.allPerfect !== row.allPerfect) parts.push(edit.allPerfect ? 'marked all correct' : 'unmarked all correct');
  if (edit.targetDate) parts.push(`enter on ${edit.targetDate}`);
  if (edit.allowPartial) parts.push('confirmed short packet');
  return parts.length ? parts.join(', ') : 'Re-checked';
}

export async function editRow(centreId: string, rowId: string, edit: RowEdit, actor: string, note?: string): Promise<TimesheetRow> {
  const row = await getRow(centreId, rowId);
  if (row.status === 'entered') throw new Error('This row is in KSIS. Undo it in KSIS first, then edit it.');

  // Picking a student for a spelling that did not match teaches that spelling.
  let pickedName: string | null = null;
  if (edit.chosenGuid) {
    const roster = await loadRoster(centreId);
    const student = roster.find((s) => s.studentGuid === edit.chosenGuid);
    pickedName = student?.name ?? null;
    const written = (row.raw as ExtractedRow).name;
    if (student && normaliseName(written) && nameSimilarity(written, student.name) < 0.95) {
      await db
        .insert(ksisAlias)
        .values({ centreId, written: normaliseName(written), studentGuid: student.studentGuid, studentName: student.name, createdBy: actor })
        .onConflictDoUpdate({
          target: [ksisAlias.centreId, ksisAlias.written],
          set: { studentGuid: student.studentGuid, studentName: student.name, createdBy: actor, createdAt: new Date() },
        });
    }
  }

  const updated = await reclassify(row, edit, 'edit', note ? `${note} (${describeEdit(row, edit, pickedName)})` : describeEdit(row, edit, pickedName), actor);

  // Same spelling elsewhere on this scan, still waiting: try again with what was just learned.
  if (pickedName) {
    const written = normaliseName((row.raw as ExtractedRow).name);
    const others = await db
      .select()
      .from(timesheetRow)
      .where(and(eq(timesheetRow.uploadId, row.uploadId), inArray(timesheetRow.status, ['needs_review', 'unmatched'])));
    for (const o of others) {
      if (o.id !== row.id && !o.chosenGuid && normaliseName((o.raw as ExtractedRow).name) === written) {
        await reclassify(o, {}, 'edit', `Re-checked: "${(o.raw as ExtractedRow).name}" is now remembered as ${pickedName}`, actor);
      }
    }
  }
  return updated;
}

export async function setIgnored(centreId: string, rowId: string, ignored: boolean, actor: string): Promise<void> {
  const row = await getRow(centreId, rowId);
  if (row.status === 'entered') throw new Error('This row is in KSIS. Undo it in KSIS first.');
  if (ignored) {
    const [updated] = await db.update(timesheetRow).set({ status: 'ignored', updatedAt: new Date() }).where(eq(timesheetRow.id, rowId)).returning();
    if (updated) {
      await db.delete(timesheetUnmatched).where(eq(timesheetUnmatched.rowId, rowId));
      await addVersion(db, updated, 'ignore', 'Ignored — will not be entered', actor);
    }
  } else {
    await reclassify(row, {}, 'restore', 'No longer ignored', actor);
  }
}

/** The instructor says this student is not in KSIS: list it there, never enter it. */
export async function markNotInKsis(centreId: string, rowId: string, actor: string, why: string): Promise<void> {
  const row = await getRow(centreId, rowId);
  if (row.status === 'entered') throw new Error('This row is in KSIS. Undo it in KSIS first.');
  const [u] = await db
    .update(timesheetRow)
    .set({ status: 'unmatched', issues: ['Not in KSIS (instructor)'], updatedAt: new Date() })
    .where(eq(timesheetRow.id, rowId))
    .returning();
  if (u) {
    await syncUnmatched(u);
    await addVersion(db, u, 'edit', why, actor);
  }
}

/**
 * Applies an instructor's plain-English note: Claude proposes the edit, and it goes
 * through exactly the same checks as a manual fix.
 */
export async function applyNote(centreId: string, rowId: string, note: string, actor: string): Promise<string> {
  const d = await decideFromText(centreId, rowId, note, 'instructor');
  if (d.action === 'unclear') throw new Error(`${d.explanation} Add a little more detail, or use Fix.`);
  return applyDecision(centreId, rowId, d, `Instructor note: "${note.slice(0, 200)}" — ${d.explanation}`, actor);
}

async function decideFromText(centreId: string, rowId: string, text: string, source: 'instructor' | 'sheet') {
  const { interpretNote } = await import('./instruct');
  const row = await getRow(centreId, rowId);
  const [upload] = await db.select({ classDate: timesheetUpload.classDate }).from(timesheetUpload).where(eq(timesheetUpload.id, row.uploadId));
  const roster = await loadRoster(centreId);
  const f = fieldsOf(row);
  return interpretNote({
    source,
    note: text,
    row: {
      writtenName: f.name,
      subject: f.subject,
      levelSheet: f.levelSheet,
      marks: f.marks,
      sheetDate: row.classDate ?? upload?.classDate ?? '',
      issues: row.issues as string[],
    },
    roster,
  });
}

/** Carries out a decision read from a note or a sheet comment, through the same checks as a manual fix. */
async function applyDecision(centreId: string, rowId: string, d: NoteDecision, quoted: string, actor: string): Promise<string> {
  const roster = await loadRoster(centreId);
  if (d.action === 'ignore') {
    await setIgnored(centreId, rowId, true, actor);
    return d.explanation;
  }
  if (d.action === 'not_in_ksis') {
    await markNotInKsis(centreId, rowId, actor, quoted);
    return d.explanation;
  }
  let chosenGuid: string | undefined;
  if (d.studentName) {
    const s = roster.find((x) => x.name.toLowerCase() === d.studentName.toLowerCase());
    if (!s) throw new Error(`"${d.studentName}" is not in the KSIS student list. Use Fix to pick the student.`);
    chosenGuid = s.studentGuid;
  }
  const edit: RowEdit = {
    ...(chosenGuid ? { chosenGuid } : {}),
    ...(d.subject ? { subject: d.subject } : {}),
    ...(d.levelSheet ? { levelSheet: d.levelSheet } : {}),
    ...(d.marks ? { marks: d.marks, allPerfect: false } : {}),
    ...(d.allCorrect === 'yes' ? { allPerfect: true, marks: '~' } : {}),
    ...(/^\d{4}-\d{2}-\d{2}$/.test(d.enterOnDate) ? { targetDate: d.enterOnDate } : {}),
  };
  const updated = await editRow(centreId, rowId, edit, actor, quoted);
  return updated.status === 'ready' ? `${d.explanation} It is ready for KSIS.` : `${d.explanation} Still held: ${(updated.issues as string[])[0] ?? 'see the row'}`;
}

/**
 * A held row whose sheet has a comment: let the comment help, once. "did the 12/1
 * packet", "practice packet", "this is Omar" become the same edit an instructor's note
 * would, and still have to pass the KSIS check. A comment about something else changes
 * nothing. Each row is tried at most once (its history gets a 'comment_assist'
 * version), and nothing here ever throws: it is a helper, never a step that can fail.
 * Returns how many rows it changed.
 */
export async function assistFromComments(centreId: string, rowIds?: string[]): Promise<number> {
  let changed = 0;
  try {
    if (!process.env.ANTHROPIC_API_KEY) return 0;
    const held = await db
      .select()
      .from(timesheetRow)
      .where(
        and(
          eq(timesheetRow.centreId, centreId),
          inArray(timesheetRow.status, ['needs_review', 'unmatched']),
          ...(rowIds ? [inArray(timesheetRow.id, rowIds.length ? rowIds : ['00000000-0000-0000-0000-000000000000'])] : []),
        ),
      );
    const candidates = held.filter((r) => cleanCommentText(r) && !(r.issues as string[]).some((i) => i.startsWith('Discontinued') || i.startsWith('Not in KSIS (instructor)')));
    if (!candidates.length) return 0;
    const tried = new Set(
      (
        await db
          .select({ rowId: timesheetRowVersion.rowId })
          .from(timesheetRowVersion)
          .where(and(inArray(timesheetRowVersion.rowId, candidates.map((r) => r.id)), eq(timesheetRowVersion.action, 'comment_assist')))
      ).map((v) => v.rowId),
    );
    const { assistModel } = await import('./instruct');
    const actor = `Claude (${assistModel()}), from the sheet's comment`;
    for (const row of candidates) {
      if (tried.has(row.id)) continue;
      const comment = cleanCommentText(row)!;
      try {
        const d = await decideFromText(centreId, row.id, comment, 'sheet');
        const act = d.action !== 'unclear';
        await addVersion(db, row, 'comment_assist', act ? `Sheet comment "${comment}": ${d.explanation}` : `Sheet comment "${comment}" does not say how to enter the row; left as it was`, actor);
        if (!act) continue;
        await applyDecision(centreId, row.id, d, `Sheet comment: "${comment}" — ${d.explanation}`, actor);
        changed++;
      } catch (err) {
        await addVersion(db, row, 'comment_assist', `Sheet comment "${comment}" could not be used: ${(err as Error).message}`, actor).catch(() => {});
      }
    }
  } catch {
    // A helper only: a failure here leaves the rows exactly as they were.
  }
  return changed;
}

function cleanCommentText(row: Pick<TimesheetRow, 'raw'>): string | null {
  const c = ((row.raw as ExtractedRow).comment ?? '').replace(/\s+/g, ' ').trim();
  return c ? c.slice(0, 300) : null;
}

/** Puts a row back the way it was at an earlier version. Itself recorded as a new version. */
export async function revertRow(centreId: string, rowId: string, version: number, actor: string): Promise<void> {
  const row = await getRow(centreId, rowId);
  if (row.status === 'entered') throw new Error('This row is in KSIS. Undo it in KSIS first, then revert.');
  const [v] = await db
    .select()
    .from(timesheetRowVersion)
    .where(and(eq(timesheetRowVersion.rowId, rowId), eq(timesheetRowVersion.version, version)));
  if (!v) throw new Error('No such version');
  const s = v.snapshot as RowSnapshot;
  const updated = await reclassify(
    row,
    s.overrides
      ? { chosenGuid: s.chosenGuid, subject: s.overrides.subject, levelSheet: s.overrides.levelSheet, marks: s.overrides.marks, allPerfect: s.allPerfect, targetDate: s.targetDate, allowPartial: s.allowPartial }
      : { chosenGuid: s.chosenGuid, subject: s.subject, levelSheet: s.levelSheet, marks: s.marks, allPerfect: s.allPerfect, targetDate: s.targetDate, allowPartial: s.allowPartial },
    'revert',
    `Reverted to version ${version}`,
    actor,
  );
  if (s.status === 'ignored' && updated.status !== 'ignored') {
    await setIgnored(centreId, rowId, true, actor);
  }
}

/** Asks the next "Enter into KSIS" session to take this row's grades back out of KSIS. */
export async function requestUndo(centreId: string, rowId: string, actor: string): Promise<void> {
  const row = await getRow(centreId, rowId);
  const [change] = await db
    .select()
    .from(ksisChange)
    .where(and(eq(ksisChange.rowId, rowId), eq(ksisChange.status, 'applied')))
    .orderBy(desc(ksisChange.createdAt))
    .limit(1);
  if (!change) throw new Error('There is nothing in KSIS to undo for this row.');
  await db.update(ksisChange).set({ status: 'undo_requested', note: `Requested by ${actor}` }).where(eq(ksisChange.id, change.id));
  await addVersion(db, row, 'edit', 'Undo in KSIS requested — runs in the next "Enter into KSIS" session', actor);
}

export async function cancelUndo(centreId: string, rowId: string, actor: string): Promise<void> {
  const row = await getRow(centreId, rowId);
  await db
    .update(ksisChange)
    .set({ status: 'applied', note: null })
    .where(and(eq(ksisChange.rowId, rowId), eq(ksisChange.status, 'undo_requested')));
  await addVersion(db, row, 'edit', 'Undo request cancelled', actor);
}

/** After a roster read: everything still waiting on a match gets another try. */
export async function recheckWaiting(centreId: string, includeReady = false): Promise<number> {
  const waiting = await db
    .select()
    .from(timesheetRow)
    .where(and(eq(timesheetRow.centreId, centreId), inArray(timesheetRow.status, includeReady ? ['ready', 'needs_review', 'unmatched'] : ['needs_review', 'unmatched'])));
  let changed = 0;
  for (const r of waiting) {
    // Rows the KSIS check already held (or moved) were decided by the score card, not
    // by the student list; a fresh list does not change them.
    if (r.ksisPlan) continue;
    const before = r.status;
    const u = await reclassify(r, {}, 'edit', 'Re-checked against the updated KSIS student list', 'KSIS bot');
    if (u.status !== before) changed++;
  }
  return changed;
}

// ─── What the bot works from, and what it reports ────────────────────────────────

export type QueueItem = {
  rowId: string;
  updatedAt: string;
  studentGuid: string;
  classId: string;
  studentName: string;
  subject: Subject;
  input: EntryInput;
  /**
   * Set when the student is not certain: try each, enter only if exactly one has this
   * exact packet planned for the day. studentGuid/classId above are then empty.
   */
  shortlist?: ShortlistEntry[];
  /**
   * Days already filled by the bot from other time-sheet rows, per
   * "studentGuid:classId" — so a packet repeated by plan goes on its next row.
   */
  usedDates: Record<string, string[]>;
  /**
   * The sheet's Time and Comments for this row, to go on the same day row as the
   * grades when KSIS's cells are empty. `notes` say why something was left out.
   * Optional so a queue from an older server still works.
   */
  extras?: { time: number | null; comment: string | null; notes: string[] };
  /**
   * Set on a row already in KSIS whose time and comment are not there yet: open the
   * card on this day and add only those. No grades are touched.
   */
  extrasOnly?: { date: string };
  /**
   * The page this row is on. `dateUnsure`: its Date box was blank or not believable, so
   * the date is a guess; the bot first estimates it from where KSIS planned the page's
   * packets, then enters the page.
   */
  page?: { key: string; dateUnsure: boolean };
};

export type UndoItem = {
  changeId: string;
  rowId: string;
  studentGuid: string;
  classId: string;
  studentName: string;
  subject: Subject;
  cardRow: number;
  cardDate: string;
  cells: { col: number; before: string | null; after: string }[];
  /** The Time and Comments the bot typed with these grades: cleared too, if KSIS still shows them. */
  extras?: { time?: number; comment?: string } | null;
};

/** The sheet's time and comment for a row, ready for KSIS. */
export function extrasOf(row: Pick<TimesheetRow, 'raw' | 'secondRead' | 'time'>): { time: number | null; comment: string | null; notes: string[] } {
  const raw = row.raw as ExtractedRow;
  const second = row.secondRead as ExtractedRow | null;
  return sheetExtras({ edited: row.time, time: raw.time, comment: raw.comment, unclear: raw.unclear, second });
}

/**
 * `withExtras`: the bot asking knows how to add a time and comment on their own (it
 * sends ?extras=1). An older bot is never sent "extras only" items, which it would
 * mistake for rows to enter.
 */
export async function buildQueue(centreId: string, withExtras = true): Promise<{ items: QueueItem[]; undos: UndoItem[] }> {
  const rows = await db
    .select({ row: timesheetRow, classDate: timesheetUpload.classDate, datesWritten: timesheetUpload.datesWritten, uploadedAt: timesheetUpload.createdAt })
    .from(timesheetRow)
    .innerJoin(timesheetUpload, eq(timesheetUpload.id, timesheetRow.uploadId))
    .where(and(eq(timesheetRow.centreId, centreId), eq(timesheetRow.status, 'ready')))
    .orderBy(asc(timesheetUpload.classDate), asc(timesheetRow.page), asc(timesheetRow.line));
  // A page's date is sure only when its own Date box says the date the row carries.
  const pageInfo = (r: (typeof rows)[number]) => {
    const written = ((r.datesWritten as string[]) ?? [])[r.row.page - 1] ?? '';
    const d = written ? parseWrittenDate(written, new Date(r.uploadedAt).getUTCFullYear()) : null;
    return { key: `${r.row.uploadId}:${r.row.page}`, dateUnsure: !d || d !== r.row.classDate };
  };

  // Packets per student, subject and day on each scan, to recognise a several-packet day.
  const uploadIds = [...new Set(rows.map((r) => r.row.uploadId))];
  const all = uploadIds.length
    ? await db
        .select({ uploadId: timesheetRow.uploadId, day: timesheetRow.classDate, guid: timesheetRow.studentGuid, subject: timesheetRow.subject })
        .from(timesheetRow)
        .where(and(inArray(timesheetRow.uploadId, uploadIds), inArray(timesheetRow.status, ['ready', 'needs_review', 'entered', 'already_entered'])))
    : [];
  const packets = new Map<string, number>();
  for (const r of all) {
    const k = `${r.uploadId}:${r.day}:${r.guid}:${r.subject}`;
    packets.set(k, (packets.get(k) ?? 0) + 1);
  }

  const applied = await db
    .select({ rowId: ksisChange.rowId, guid: ksisChange.studentGuid, classId: ksisChange.classId, cardRow: ksisChange.cardRow, cardDate: ksisChange.cardDate })
    .from(ksisChange)
    .where(and(eq(ksisChange.centreId, centreId), inArray(ksisChange.status, ['applied', 'undo_requested'])));
  const usedFor = (rowId: string) => {
    const out: Record<string, string[]> = {};
    for (const a of applied) if (a.rowId !== rowId) (out[`${a.guid}:${a.classId}`] ??= []).push(a.cardDate);
    return out;
  };

  const roster = new Map((await loadRoster(centreId)).map((s) => [s.studentGuid, s]));
  const items: QueueItem[] = [];
  for (const r of rows) {
    const { row, classDate } = r;
    if (!row.subject) continue;
    const subject = row.subject as Subject;
    const f = fieldsOf(row);
    const second = secondFieldsOf(row);
    const marks = parseMarks(f.marks, f.allPerfect);
    // The second reader's marks can disagree; "-97-79-" read as percentages is only a fallback.
    const alts = [second ? parseMarks(second.marks, second.allPerfect) : null].filter(
      (m): m is NonNullable<typeof m> => !!m && JSON.stringify(m) !== JSON.stringify(marks),
    );
    const fallbacks = [percentReadings(f.marks), second ? percentReadings(second.marks) : null].filter((m): m is NonNullable<typeof m> => !!m);
    const base = {
      rowId: row.id,
      updatedAt: row.updatedAt.toISOString(),
      subject,
      usedDates: usedFor(row.id),
      extras: extrasOf(row),
      page: pageInfo(r),
    };
    const input: EntryInput = {
      classDate: row.classDate ?? classDate,
      targetDate: row.targetDate,
      allowPartial: row.allowPartial,
      marks,
      marksAlts: alts,
      marksFallbacks: fallbacks,
      levelSheets: [],
    };
    if (row.confirm === 'plan') {
      const shortlist = row.shortlist as ShortlistEntry[];
      if (!shortlist.length) continue;
      items.push({ ...base, studentGuid: '', classId: '', studentName: shortlist.map((e) => e.studentName).join(' / '), input: { ...input, strict: true }, shortlist });
      continue;
    }
    if (!row.studentGuid || !row.classId) continue;
    const current = roster.get(row.studentGuid)?.subjects.find((s) => s.subject === subject)?.level ?? '';
    const texts = [...new Set([f.levelSheet, second?.levelSheet].filter((x): x is string => !!x))];
    const levelSheets = texts
      .flatMap((t) => parseLevelSheet(t, subject))
      // A sheet number written without its level ("5a") is given the student's current
      // level — and still only entered if the day's packet agrees.
      .map((ls) => (ls.level ? ls : { ...ls, level: current }))
      .filter((ls, i, arr) => arr.findIndex((x) => x.level === ls.level && x.sheet === ls.sheet) === i);
    items.push({
      ...base,
      studentGuid: row.studentGuid,
      classId: row.classId,
      studentName: row.studentName ?? '',
      input: { ...input, levelSheets, multiPacket: (packets.get(`${row.uploadId}:${row.classDate}:${row.studentGuid}:${row.subject}`) ?? 0) > 1 },
    });
  }

  if (withExtras) items.push(...(await extrasBackfill(centreId)));

  const changes = await db.select().from(ksisChange).where(and(eq(ksisChange.centreId, centreId), eq(ksisChange.status, 'undo_requested')));
  const undos: UndoItem[] = changes.map((c) => ({
    changeId: c.id,
    rowId: c.rowId,
    studentGuid: c.studentGuid,
    classId: c.classId,
    studentName: c.studentName,
    subject: c.subject as Subject,
    cardRow: c.cardRow,
    cardDate: c.cardDate,
    cells: c.cells as UndoItem['cells'],
    extras: (c.extras as UndoItem['extras']) ?? null,
  }));
  return { items, undos };
}

/**
 * Rows already in KSIS whose time and comment have not been added yet (entered before
 * the bot wrote them, or by a bot that did not): one "extras only" item each, for the
 * day the grades went on. Rows with nothing to add, or with an Undo waiting, are left out.
 */
async function extrasBackfill(centreId: string): Promise<QueueItem[]> {
  const rows = await db
    .select()
    .from(timesheetRow)
    .where(and(eq(timesheetRow.centreId, centreId), inArray(timesheetRow.status, ['entered', 'already_entered']), isNull(timesheetRow.ksisExtras)))
    .orderBy(asc(timesheetRow.classDate), asc(timesheetRow.page), asc(timesheetRow.line));
  if (!rows.length) return [];
  const undoing = new Set(
    (
      await db
        .select({ rowId: ksisChange.rowId })
        .from(ksisChange)
        .where(and(eq(ksisChange.centreId, centreId), eq(ksisChange.status, 'undo_requested')))
    ).map((c) => c.rowId),
  );
  const out: QueueItem[] = [];
  for (const row of rows) {
    const date = (row.ksisPlan as { date?: string } | null)?.date;
    if (!date || !row.studentGuid || !row.classId || !row.subject || undoing.has(row.id)) continue;
    const extras = extrasOf(row);
    if (extras.time == null && !extras.comment) continue;
    out.push({
      rowId: row.id,
      updatedAt: row.updatedAt.toISOString(),
      studentGuid: row.studentGuid,
      classId: row.classId,
      studentName: row.studentName ?? '',
      subject: row.subject as Subject,
      input: { classDate: row.classDate ?? date, levelSheets: [], marks: { kind: 'none' } },
      usedDates: {},
      extras,
      extrasOnly: { date },
    });
  }
  return out;
}

export type BotResult = {
  rowId: string;
  mode: 'check' | 'enter';
  /** For a shortlisted row: the one student whose score card confirmed it. */
  confirmed?: { studentGuid: string; classId: string; studentName: string };
  /**
   * The score card settled it without a person: no similar student has this packet
   * (not in KSIS), or a certain student's level is not planned (a practice packet).
   */
  resolution?: 'not_in_ksis' | 'practice' | 'discontinued';
  plan: EntryPlan;
  /** Present when grades were written: exactly what changed, and the card beforehand. */
  change?: { cardRow: number; cardDate: string; cells: { col: number; before: string | null; after: string }[]; backup: unknown };
  /** What became of the row's time and comment (enter mode, grades written or already there). */
  extras?: ExtrasResult;
  error?: string;
};

export type ExtrasResult = { status: 'done' | 'failed'; wrote: { time?: number; comment?: string }; notes: string[] };

function describeExtras(wrote: ExtrasResult['wrote']): string {
  const parts: string[] = [];
  if (wrote.time !== undefined) parts.push(`time ${wrote.time} min`);
  if (wrote.comment !== undefined) parts.push(`comment "${wrote.comment}"`);
  return parts.join(', ');
}

function describePlan(plan: EntryPlan): string {
  if (plan.kind === 'write') return `${plan.date} ${plan.level} ${plan.from}–${plan.to}: ${plan.cells.map((c) => `${c.col}:${c.value}`).join(' ')}`;
  if (plan.kind === 'review') return plan.reason;
  return `${plan.date}: KSIS already held these grades`;
}

export async function recordBotResult(centreId: string, r: BotResult): Promise<{ ok: boolean; error?: string }> {
  const row = await getRow(centreId, r.rowId).catch(() => null);
  if (!row) return { ok: false, error: 'row not found' };
  if (row.status !== 'ready') return { ok: false, error: `row is ${row.status}, not ready` };
  const now = new Date();
  if (r.confirmed && row.confirm === 'plan' && r.plan.kind !== 'review' && !r.error && r.mode === 'enter') {
    // The score card settled who it is. Record the student, and the spelling for next time.
    const written = normaliseName((row.raw as ExtractedRow).name);
    await db
      .update(timesheetRow)
      .set({ studentGuid: r.confirmed.studentGuid, classId: r.confirmed.classId, studentName: r.confirmed.studentName })
      .where(eq(timesheetRow.id, row.id));
    row.studentGuid = r.confirmed.studentGuid;
    row.classId = r.confirmed.classId;
    row.studentName = r.confirmed.studentName;
    row.warnings = [...(row.warnings as string[]), `Confirmed as ${r.confirmed.studentName}: the only one with this packet planned that day`];
    if (written && nameSimilarity((row.raw as ExtractedRow).name, r.confirmed.studentName) < 0.95) {
      await db
        .insert(ksisAlias)
        .values({ centreId, written, studentGuid: r.confirmed.studentGuid, studentName: r.confirmed.studentName, createdBy: 'KSIS check' })
        .onConflictDoNothing();
    }
  }
  const set = (values: Partial<typeof timesheetRow.$inferInsert>) =>
    db.update(timesheetRow).set({ ...values, updatedAt: now }).where(eq(timesheetRow.id, row.id)).returning();

  if (r.error) {
    const [u] = await set({ status: 'needs_review', issues: [`KSIS entry stopped: ${r.error}`], ksisPlan: r.plan });
    if (u) await addVersion(db, u, 'ksis_held', `KSIS entry stopped: ${r.error}`, 'KSIS bot');
  } else if (r.plan.kind === 'review' && r.resolution === 'not_in_ksis') {
    const [u] = await set({ status: 'unmatched', issues: [`Not in KSIS: no similar student has this packet planned (${r.plan.reason})`], ksisPlan: r.plan });
    if (u) {
      await syncUnmatched(u);
      await addVersion(db, u, 'ksis_held', 'Moved to Not in KSIS: no similar student has this packet planned', 'KSIS bot');
    }
  } else if (r.plan.kind === 'review' && r.resolution === 'discontinued') {
    const [u] = await set({ status: 'unmatched', issues: [`Discontinued: ${row.studentName ?? 'this student'}'s KSIS score card is locked`], ksisPlan: r.plan });
    if (u) {
      await syncUnmatched(u);
      await addVersion(db, u, 'ksis_held', 'Moved to Not in KSIS: the student is discontinued (KSIS keeps the card locked)', 'KSIS bot');
    }
  } else if (r.plan.kind === 'review' && r.resolution === 'practice') {
    const [u] = await set({ status: 'ignored', warnings: [...(row.warnings as string[]), `Practice packet: ${r.plan.reason}`], ksisPlan: r.plan });
    if (u) await addVersion(db, u, 'ignore', `Ignored automatically as a practice packet: ${r.plan.reason}`, 'KSIS bot');
  } else if (r.plan.kind === 'review') {
    // The date it was judged against, kept with the plan: an automatic second look is
    // only worth taking once that date has changed.
    const [u] = await set({ status: 'needs_review', issues: [r.plan.reason], suggestedDate: r.plan.suggestedDate ?? null, ksisPlan: { ...r.plan, plannedFor: row.classDate ?? null } });
    if (u) await addVersion(db, u, 'ksis_held', `Held by the KSIS check: ${r.plan.reason}`, 'KSIS bot');
    // Where KSIS planned this sheet is evidence for the page's real date.
    if (u && r.plan.seenOn) await inferPageDates(centreId, u.uploadId, 'KSIS bot');
  } else if (r.mode === 'check') {
    // A preview is not a change to the row: leave updatedAt alone, or the bot (which
    // re-checks rows whose updatedAt moved) would check the same row forever.
    await db.update(timesheetRow).set({ ksisPlan: r.plan }).where(eq(timesheetRow.id, row.id));
  } else {
    const warnings = [...new Set([...((row.warnings as string[]) ?? []), ...r.plan.warnings, ...(r.extras?.notes ?? [])])];
    const status = r.plan.kind === 'write' ? 'entered' : 'already_entered';
    // Without an extras report (an older bot) the row is left for the time-and-comment pass.
    const ksisExtras: ExtrasRecord | null = r.extras ? { status: r.extras.status, date: r.plan.date, wrote: r.extras.wrote, notes: r.extras.notes, at: now.toISOString() } : null;
    const [u] = await set({ status, ksisPlan: r.plan, warnings, enteredAt: now, ksisExtras });
    if (r.plan.kind === 'write' && r.change && row.studentGuid && row.classId) {
      await db.insert(ksisChange).values({
        centreId,
        rowId: row.id,
        studentGuid: row.studentGuid,
        classId: row.classId,
        studentName: row.studentName ?? '',
        subject: row.subject ?? '',
        cardDate: r.change.cardDate,
        cardRow: r.change.cardRow,
        cells: r.change.cells,
        extras: r.extras && Object.keys(r.extras.wrote).length ? r.extras.wrote : null,
        backup: r.change.backup as object,
      });
    }
    const extrasText = r.extras ? describeExtras(r.extras.wrote) : '';
    const what = status === 'entered' ? `Entered in KSIS: ${describePlan(r.plan)}` : describePlan(r.plan);
    if (u) await addVersion(db, u, 'ksis_entered', extrasText ? `${what}; also ${extrasText}` : what, 'KSIS bot');
    if (u && r.plan.kind === 'write' && r.plan.remainder) await addRemainderRow(u, r.plan.remainder);
    // Each entry is evidence for its page's real date.
    if (u) await inferPageDates(centreId, u.uploadId, 'KSIS bot');
  }
  return { ok: true };
}

/**
 * The sheets marked beyond a packet's end, as their own row on the next planned packet
 * (same line of the scan, pinned to that packet's day). Checked like any other row, so
 * it goes in on the bot's next pass. Never added twice for the same row.
 */
async function addRemainderRow(row: TimesheetRow, rest: { levelSheet: string; date: string; marks: string }) {
  const siblings = await db
    .select({ id: timesheetRow.id, levelSheet: timesheetRow.levelSheet })
    .from(timesheetRow)
    .where(and(eq(timesheetRow.uploadId, row.uploadId), eq(timesheetRow.page, row.page), eq(timesheetRow.line, row.line)));
  if (siblings.some((x) => x.id !== row.id && x.levelSheet === rest.levelSheet)) return;
  const [copy] = await db
    .insert(timesheetRow)
    .values({
      uploadId: row.uploadId,
      centreId: row.centreId,
      page: row.page,
      line: row.line,
      raw: row.raw,
      // The second reading was about the whole line, not this remainder.
      secondRead: null,
      classDate: row.classDate,
      subject: row.subject ?? (row.raw as ExtractedRow).subject,
      chosenGuid: row.studentGuid,
      levelSheet: rest.levelSheet,
      marks: rest.marks,
      allPerfect: false,
      allowPartial: true,
      targetDate: rest.date,
      status: 'needs_review',
    })
    .returning();
  if (copy) await reclassify(copy, {}, 'carried_over', `The sheets after the end of the previous packet, carried on to ${rest.levelSheet} on ${rest.date}`, 'KSIS bot');
}

/**
 * Rows from pages with no readable date get the nearest dated page's date (scans read
 * before that rule). So do pages whose date cannot be this scan's class day: more than
 * 45 days before the upload, or after it (a misread Date box, read before uploads
 * checked this).
 */
async function dateUndatedPages(centreId: string) {
  const rows = await db
    .select({ id: timesheetRow.id, uploadId: timesheetRow.uploadId, page: timesheetRow.page, classDate: timesheetRow.classDate, uploadedAt: timesheetUpload.createdAt })
    .from(timesheetRow)
    .innerJoin(timesheetUpload, eq(timesheetUpload.id, timesheetRow.uploadId))
    .where(eq(timesheetRow.centreId, centreId));
  const plausible = (d: string | null, uploadedAt: Date): string | null => {
    if (!d) return null;
    const daysBefore = (Date.parse(new Date(uploadedAt).toISOString().slice(0, 10)) - Date.parse(d)) / 86_400_000;
    return daysBefore >= -1 && daysBefore <= 45 ? d : null;
  };
  const byUpload = new Map<string, Map<number, string | null>>();
  for (const r of rows) {
    const pages = byUpload.get(r.uploadId) ?? new Map<number, string | null>();
    const d = plausible(r.classDate, r.uploadedAt);
    if (!pages.has(r.page) || (d && !pages.get(r.page))) pages.set(r.page, d);
    byUpload.set(r.uploadId, pages);
  }
  for (const [uploadId, pages] of byUpload) {
    const nums = [...pages.keys()].sort((a, b) => a - b);
    for (const p of nums) {
      if (pages.get(p)) continue;
      let date: string | null = null;
      for (let k = 1; k <= nums.length && !date; k++) date = pages.get(p - k) || pages.get(p + k) || null;
      if (date) await db.update(timesheetRow).set({ classDate: date }).where(and(eq(timesheetRow.uploadId, uploadId), eq(timesheetRow.page, p)));
    }
  }
}

/**
 * A page's date, estimated from KSIS: the days its rows went in, and the days KSIS planned
 * the packets of rows it held. When at least three rows, and at least half, fall within a
 * week of one day, that is the page's date — an undated page, a misread Date box, or a page
 * of older work. Held rows dated more than a week away are re-dated and queued again.
 * Returns how many rows were queued.
 */
export async function inferPageDates(centreId: string, uploadId?: string, actor = 'CenterLine'): Promise<number> {
  const rows = await db
    .select()
    .from(timesheetRow)
    .where(uploadId ? and(eq(timesheetRow.centreId, centreId), eq(timesheetRow.uploadId, uploadId)) : eq(timesheetRow.centreId, centreId));
  const pages = new Map<string, TimesheetRow[]>();
  for (const r of rows) pages.set(`${r.uploadId}:${r.page}`, [...(pages.get(`${r.uploadId}:${r.page}`) ?? []), r]);
  let queued = 0;
  for (const group of pages.values()) {
    // Evidence: the day each entered row went in, and for a held row of a student we are
    // sure of, the day KSIS planned the packet holding its sheet (the bot's `seenOn`).
    const evidence = group
      .map((r) => {
        const plan = r.ksisPlan as { kind?: string; date?: string; seenOn?: string } | null;
        if ((r.status === 'entered' || r.status === 'already_entered') && plan?.date) return plan.date;
        if (r.status === 'needs_review' && plan?.kind === 'review' && plan.seenOn) return plan.seenOn;
        return null;
      })
      .filter((d): d is string => !!d);
    const guess = guessFromKsis(evidence);
    if (!guess) continue;
    const top = guess.date;
    for (const r of group) {
      // Within a week already: the usual KSIS check covers that, and re-dating would only
      // chase the estimate around.
      if (!r.classDate || r.targetDate || daysApart(r.classDate, top) <= 7) continue;
      const plan = r.ksisPlan as { kind?: string } | null;
      const retry = r.status === 'needs_review' && plan?.kind === 'review' && (r.studentGuid || r.confirm === 'plan');
      if (!retry && r.status !== 'ready') continue;
      const [u] = await db
        .update(timesheetRow)
        .set({ classDate: top, status: 'ready', issues: [], ksisPlan: null, updatedAt: new Date() })
        .where(eq(timesheetRow.id, r.id))
        .returning();
      if (u) {
        await addVersion(db, u, 'redated', `Page date estimated as ${top} from KSIS: ${guess.agree} of ${guess.of} rows on this page have their packet planned within a week of it`, actor);
        queued++;
      }
    }
  }
  return queued;
}

/**
 * Puts rows the KSIS check held back in the queue again, to be judged under the current
 * rules (after the rules improve, or KSIS's plan changed). Rows a person has edited
 * since keep their state. Returns how many were queued.
 */
export async function retryKsisHeld(centreId: string, actor: string): Promise<number> {
  return (await retryKsisHeldRows(centreId, actor)).length;
}

/**
 * As above, but says which rows became enterable — the bot needs to know if they repeat.
 *
 * `onlyIfDateChanged`: the bot's own second look, taken when its queue drains. KSIS has
 * already refused these rows once this session; the one thing that can change the answer
 * is the page's date, learned from what did go in. Without this it frees every held row
 * again, walks the same cards, and is told the same no — 144 rows, nothing entered, on
 * the run that showed this up. The button a person presses stays unconditional, because
 * there the reason to look again is usually a rule that has changed.
 */
export async function retryKsisHeldRows(centreId: string, actor: string, opts: { onlyIfDateChanged?: boolean } = {}): Promise<string[]> {
  await dateUndatedPages(centreId);
  await inferPageDates(centreId, undefined, actor);
  // Held for review, moved to Not in KSIS, or set aside as a practice packet — each by
  // the KSIS check (it left its plan on the row), never by a person.
  const held = await db
    .select()
    .from(timesheetRow)
    .where(and(eq(timesheetRow.centreId, centreId), inArray(timesheetRow.status, ['needs_review', 'unmatched', 'ignored'])));
  const freed: string[] = [];
  for (const row of held) {
    const issues = row.issues as string[];
    // Discontinued students stay where they are; a card held as locked before that rule
    // existed is moved to Not in KSIS now.
    if (issues.some((i) => i.startsWith('Discontinued'))) continue;
    // Taken back out of KSIS on purpose: only a person puts it back.
    if (issues.some((i) => i.startsWith('Taken back out of KSIS'))) continue;
    if (row.status === 'needs_review' && issues.some((i) => i.includes('greyed out for this card'))) {
      const [u] = await db
        .update(timesheetRow)
        .set({ status: 'unmatched', issues: [`Discontinued: ${row.studentName ?? 'this student'}'s KSIS score card is locked`], updatedAt: new Date() })
        .where(eq(timesheetRow.id, row.id))
        .returning();
      if (u) {
        await syncUnmatched(u);
        await addVersion(db, u, 'ksis_held', 'Moved to Not in KSIS: the student is discontinued (KSIS keeps the card locked)', actor);
      }
      continue;
    }
    const plan = row.ksisPlan as { kind?: string } | null;
    if (plan?.kind !== 'review') {
      // Held when the scan was read, before KSIS saw it: checked again under the current
      // rules (which may now let KSIS settle it), unless a person has worked on it.
      if (row.status !== 'needs_review' || row.chosenGuid) continue;
      const touched = await db
        .select({ id: timesheetRowVersion.id })
        .from(timesheetRowVersion)
        .where(and(eq(timesheetRowVersion.rowId, row.id), inArray(timesheetRowVersion.action, ['edit', 'ignore', 'restore', 'revert'])))
        .limit(1);
      if (touched.length) continue;
      const u = await reclassify(row, {}, 'retry', 'Checked again under the current rules', actor);
      if (u.status === 'ready') freed.push(row.id);
      continue;
    }
    if (!row.studentGuid && row.confirm !== 'plan') continue;
    if (row.status === 'ignored' && !(row.warnings as string[]).some((w) => w.startsWith('Practice packet'))) continue;
    // Nothing has changed since KSIS refused this row: asking again gets the same answer.
    const judged = (plan as { plannedFor?: string | null }).plannedFor;
    if (opts.onlyIfDateChanged && judged !== undefined && judged === (row.classDate ?? null)) continue;
    // Judged again from scratch, so a rule change (a wider KSIS check) applies to it too.
    const u = await reclassify(row, {}, 'retry', 'Sent to KSIS again under the current rules', actor);
    if (u.status === 'ready') freed.push(row.id);
  }
  return freed;
}

/**
 * The time-and-comment pass on a row already in KSIS. Recorded once: the row is not
 * queued for it again, whatever happened. What the bot typed is added to the row's KSIS
 * change (when the bot entered the grades too), so Undo clears it with the grades.
 */
export async function recordExtrasResult(centreId: string, r: { rowId: string; date: string } & ExtrasResult): Promise<{ ok: boolean; error?: string }> {
  const row = await getRow(centreId, r.rowId).catch(() => null);
  if (!row) return { ok: false, error: 'row not found' };
  if (row.status !== 'entered' && row.status !== 'already_entered') return { ok: false, error: `row is ${row.status}, not in KSIS` };
  if (row.ksisExtras) return { ok: false, error: 'time and comment already done for this row' };
  const now = new Date();
  const record: ExtrasRecord = { status: r.status, date: r.date, wrote: r.wrote, notes: r.notes, at: now.toISOString() };
  const warnings = [...new Set([...((row.warnings as string[]) ?? []), ...r.notes])];
  const [u] = await db.update(timesheetRow).set({ ksisExtras: record, warnings, updatedAt: now }).where(eq(timesheetRow.id, row.id)).returning();
  if (Object.keys(r.wrote).length) {
    const [change] = await db
      .select()
      .from(ksisChange)
      .where(and(eq(ksisChange.rowId, row.id), eq(ksisChange.status, 'applied'), eq(ksisChange.cardDate, r.date)))
      .orderBy(desc(ksisChange.createdAt))
      .limit(1);
    if (change) await db.update(ksisChange).set({ extras: { ...((change.extras as object) ?? {}), ...r.wrote } }).where(eq(ksisChange.id, change.id));
  }
  const text = describeExtras(r.wrote);
  if (u) {
    await addVersion(
      db,
      u,
      'ksis_extras',
      text ? `Added to KSIS on ${r.date}: ${text}` : `Time and comment not added on ${r.date}${r.notes.length ? `: ${r.notes.join('; ')}` : ''}`,
      'KSIS bot',
    );
  }
  return { ok: true };
}

export async function recordUndoResult(centreId: string, changeId: string, ok: boolean, note: string): Promise<void> {
  const [change] = await db.select().from(ksisChange).where(and(eq(ksisChange.id, changeId), eq(ksisChange.centreId, centreId)));
  if (!change) return;
  if (!ok) {
    await db.update(ksisChange).set({ status: 'undo_failed', note }).where(eq(ksisChange.id, changeId));
    const row = await getRow(centreId, change.rowId).catch(() => null);
    if (row) await addVersion(db, row, 'edit', `Undo in KSIS did not complete: ${note}`, 'KSIS bot');
    return;
  }
  await db.update(ksisChange).set({ status: 'undone', note, undoneAt: new Date() }).where(eq(ksisChange.id, changeId));
  const [u] = await db
    .update(timesheetRow)
    .set({ status: 'needs_review', issues: ['Taken back out of KSIS. Fix the row and it will be entered again, or ignore it.'], enteredAt: null, updatedAt: new Date() })
    .where(eq(timesheetRow.id, change.rowId))
    .returning();
  if (u) await addVersion(db, u, 'ksis_undone', `Undone in KSIS: ${change.cardDate}, columns ${(change.cells as { col: number }[]).map((c) => c.col).join(', ')} cleared`, 'KSIS bot');
}
