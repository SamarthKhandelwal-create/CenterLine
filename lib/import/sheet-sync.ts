import 'server-only';
import { createSign } from 'node:crypto';
import * as XLSX from 'xlsx';
import { and, eq, lte } from 'drizzle-orm';
import { db } from '@/db';
import { centre as centreT, ksisAlias, ksisStudent, rosterSync, student as studentT } from '@/db/schema';
import { analyzeImport, type ImportPlan } from './analyze';
import { commitImport, type CommitResult } from './commit';
import { matchColumns } from './match-columns';
import { detectHeaderRow, parseSpreadsheet } from './parse';
import { nameSimilarity, normaliseName } from '@/lib/timesheets/match';

/**
 * Once a month, each centre's student list is read from the spreadsheet the owner keeps
 * in Google Drive and applied to CenterLine, exactly as if the instructor had uploaded
 * it on the Import page: new students are added, changed ones updated, nobody is
 * removed for being missing (a half-finished sheet must not wipe the roster), and a
 * row that could be one of two students is left for a person.
 *
 * "U" under Math or Read means the student is enrolled but not in KSIS. They are in
 * CenterLine like anyone else, and are also put on the time sheets' Not in KSIS list,
 * so their time-sheet rows are filed there instead of waiting for a KSIS match.
 */

/** The spreadsheet each centre's list lives in (the id from its Google Drive link). */
export const ROSTER_SOURCES: { centreName: string; fileId: string }[] = [
  { centreName: 'Kumon of Liberty Township - North', fileId: '1GPyN4nsO8q6D8VPiRxq4GAGPnWLGx-C0' },
  { centreName: 'Kumon of Mason West', fileId: '1B1CxjaHKwxMZtSPnbmM9APVyucxmAr6j' },
];

/** Marks Not-in-KSIS entries this sync added, so it can take back the ones no longer "U". */
const SYNC_ACTOR = 'roster sync';

export type SyncResult = {
  centre: string;
  applied: boolean;
  counts: ImportPlan['counts'];
  commit?: CommitResult;
  /** Students marked U in every subject they take, and so not in KSIS. */
  notInKsis: { added: string[]; removed: string[]; inKsisAnyway: string[] };
  /** New and changed students, for the record and a dry run's preview. */
  changes: string[];
  ambiguous: string[];
  /** Discontinued (Class D) students on the sheet whom CenterLine never had: not added. */
  skippedDiscontinued: number;
};

// ─── Fetching the file ───────────────────────────────────────────────────────────

/**
 * The spreadsheet's bytes. With GOOGLE_SERVICE_ACCOUNT_JSON set (a service account's
 * key, the file shared with its address), the Drive API reads it while it stays
 * private. Without it, the file must be shared as "anyone with the link can view".
 */
export async function fetchSheet(fileId: string): Promise<Buffer> {
  const key = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const bytes = key ? await fetchWithServiceAccount(fileId, key) : await fetchPublic(fileId);
  // xlsx files are zip archives; anything else is a sign-in page or an error.
  if (bytes.subarray(0, 2).toString('latin1') !== 'PK') {
    throw new Error(
      key
        ? 'Google Drive did not return a spreadsheet. Share the file with the service account address (client_email in GOOGLE_SERVICE_ACCOUNT_JSON).'
        : 'Google Drive did not return a spreadsheet: the file is private. Share it as "anyone with the link can view", or set GOOGLE_SERVICE_ACCOUNT_JSON.',
    );
  }
  return bytes;
}

async function fetchPublic(fileId: string): Promise<Buffer> {
  // An uploaded .xlsx downloads from Drive; a native Google Sheet exports.
  for (const url of [
    `https://drive.google.com/uc?export=download&id=${fileId}`,
    `https://docs.google.com/spreadsheets/d/${fileId}/export?format=xlsx`,
  ]) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) continue;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.subarray(0, 2).toString('latin1') === 'PK') return buf;
  }
  return Buffer.alloc(0);
}

async function fetchWithServiceAccount(fileId: string, keyJson: string): Promise<Buffer> {
  const key = JSON.parse(keyJson) as { client_email: string; private_key: string };
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 600,
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url');
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  });
  const token = ((await tokenRes.json().catch(() => ({}))) as { access_token?: string }).access_token;
  if (!token) throw new Error(`Google refused the service account (${tokenRes.status}). Check GOOGLE_SERVICE_ACCOUNT_JSON.`);
  const auth = { authorization: `Bearer ${token}` };
  const meta = (await (await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=mimeType&supportsAllDrives=true`, { headers: auth })).json()) as {
    mimeType?: string;
  };
  const url =
    meta.mimeType === 'application/vnd.google-apps.spreadsheet'
      ? `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=application%2Fvnd.openxmlformats-officedocument.spreadsheetml.sheet`
      : `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
  const res = await fetch(url, { headers: auth });
  return res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
}

// ─── "U": enrolled, not in KSIS ──────────────────────────────────────────────────

/**
 * Names of students whose every ticked subject is "U". A student with U in Math but Y
 * in Reading is in KSIS for Reading, so is not listed: the Not in KSIS list goes by
 * name, and would otherwise catch their Reading rows too.
 */
export function onHoldNames(rows: string[][]): string[] {
  const headerRowIndex = detectHeaderRow(rows);
  const mapping = matchColumns(rows[headerRowIndex] ?? []);
  const subjectCols = (mapping.subjectColumns ?? []).map((s) => s.column);
  if (!subjectCols.length) return [];
  const at = (row: string[], i: number | undefined) => (i === undefined ? '' : (row[i] ?? '').trim());
  const out: string[] = [];
  const statusCol = (rows[headerRowIndex] ?? []).findIndex((c) => c === 'Status');
  for (const row of rows.slice(headerRowIndex + 1)) {
    // A discontinued student has no time-sheet rows to file.
    if (statusCol >= 0 && row[statusCol] === 'inactive') continue;
    const flags = subjectCols.map((c) => at(row, c).toLowerCase()).filter(Boolean);
    if (!flags.length || !flags.every((f) => f === 'u')) continue;
    const name = at(row, mapping.fullName) || [at(row, mapping.firstName), at(row, mapping.lastName)].filter(Boolean).join(' ');
    if (normaliseName(name)) out.push(name);
  }
  return [...new Set(out)];
}

/**
 * Brings the time sheets' Not in KSIS list in line with the sheet's U students: adds
 * the new ones (unless KSIS does have a student by that name after all) and takes back
 * entries this sync added for students who are no longer U. Entries the instructor
 * typed are never touched.
 */
async function syncNotInKsis(centreId: string, names: string[], apply: boolean): Promise<SyncResult['notInKsis']> {
  const [aliases, ksis] = await Promise.all([
    db.select().from(ksisAlias).where(and(eq(ksisAlias.centreId, centreId), eq(ksisAlias.studentGuid, ''))),
    db.select({ name: ksisStudent.name }).from(ksisStudent).where(eq(ksisStudent.centreId, centreId)),
  ]);
  const listed = new Set(aliases.map((a) => normaliseName(a.studentName)));
  const inKsisAnyway = names.filter((n) => ksis.some((k) => nameSimilarity(n, k.name) >= 0.9));
  const wanted = names.filter((n) => !inKsisAnyway.includes(n));
  const added = wanted.filter((n) => !listed.has(normaliseName(n)));
  const wantedKeys = new Set(wanted.map(normaliseName));
  const stale = aliases.filter((a) => a.createdBy === SYNC_ACTOR && !wantedKeys.has(normaliseName(a.studentName)));
  if (apply) {
    if (added.length) {
      await db
        .insert(ksisAlias)
        .values(added.map((n) => ({ centreId, written: `~${normaliseName(n)}`, studentGuid: '', studentName: n, createdBy: SYNC_ACTOR })))
        .onConflictDoNothing();
    }
    for (const a of stale) await db.delete(ksisAlias).where(and(eq(ksisAlias.centreId, centreId), eq(ksisAlias.written, a.written)));
    if (added.length || stale.length) {
      const { recheckWaiting } = await import('@/lib/timesheets/service');
      await recheckWaiting(centreId, true);
    }
  }
  return { added, removed: stale.map((a) => a.studentName), inKsisAnyway };
}

// ─── The sheet's own rows ────────────────────────────────────────────────────────

/**
 * Only the student rows. The owner's sheet numbers every student ("S. No.") and keeps
 * totals under the list ("Early Learner 34", "# of Students"), which would otherwise
 * be read as students. With a serial column, a row without a number is not a student.
 */
export function studentRows(rows: string[][]): string[][] {
  const h = detectHeaderRow(rows);
  const serial = (rows[h] ?? []).findIndex((c) => /^(s\.?\s*no\.?|sr\.?\s*no\.?|serial( no\.?)?)$/i.test(c.trim()));
  if (serial < 0) return rows;
  return [...rows.slice(0, h + 1), ...rows.slice(h + 1).filter((r) => /^\d+$/.test((r[serial] ?? '').trim()))];
}

/**
 * The owner's own meanings (the sheet's Nomenclature tab, and the owner):
 *   Class "D" = Discontinued. The student is set inactive (off the kiosk); a D student
 *     CenterLine does not have yet is not added. Removing the D brings them back.
 *   "N" under Math or Read = a new student, enrolled in that subject: read as "Y".
 * Returned as the rows the importer reads, with a Status column it understands.
 */
export function applySheetMeanings(rows: string[][]): string[][] {
  const h = detectHeaderRow(rows);
  const header = rows[h] ?? [];
  const mapping = matchColumns(header);
  const classCol = header.findIndex((c) => c.trim().toLowerCase() === 'class');
  const subjectCols = new Set((mapping.subjectColumns ?? []).map((sc) => sc.column));
  if (classCol < 0 && !subjectCols.size) return rows;
  return rows.map((row, i) => {
    if (i < h) return row;
    if (i === h) return classCol >= 0 ? [...row, 'Status'] : row;
    const out = row.map((cell, c) => (subjectCols.has(c) && cell.trim().toLowerCase() === 'n' ? 'Y' : cell));
    if (classCol >= 0) out[header.length] = isDiscontinued(row) ? 'inactive' : 'active';
    return out;
  });
  function isDiscontinued(row: string[]) {
    return classCol >= 0 && (row[classCol] ?? '').trim().toLowerCase() === 'd';
  }
}

function toXlsx(rows: string[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Students');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

// ─── One centre ──────────────────────────────────────────────────────────────────

/**
 * Reads one centre's sheet and (with apply) imports it. Refuses a file that matches
 * hardly anyone already at the centre: that is the wrong centre's list, or the wrong
 * tab, and would add a roster of strangers.
 */
export async function syncCentre(centreId: string, file: Buffer, apply: boolean): Promise<SyncResult> {
  const [c] = await db.select({ name: centreT.name }).from(centreT).where(eq(centreT.id, centreId));
  if (!c) throw new Error('Unknown centre');
  const rows = applySheetMeanings(studentRows(parseSpreadsheet(file)));
  const plan = await analyzeImport(centreId, toXlsx(rows));
  const existing = (await db.select({ id: studentT.id }).from(studentT).where(eq(studentT.centreId, centreId))).length;
  const matched = plan.counts.updated + plan.counts.unchanged + plan.counts.ambiguous;
  if (existing >= 20 && matched < existing * 0.3) {
    throw new Error(
      `Only ${matched} of the sheet's ${plan.items.length} students are already at ${c.name} (which has ${existing}). It looks like another centre's list or the wrong tab, so nothing was changed.`,
    );
  }
  // A discontinued student CenterLine has never had is not worth adding.
  const skipNew = (i: ImportPlan['items'][number]) => i.action === 'new' && i.candidate.status === 'inactive';
  const name = (i: ImportPlan['items'][number]) => `${i.candidate.firstName} ${i.candidate.lastName}`.trim();
  const changes = plan.items
    .filter((i) => (i.action === 'new' && !skipNew(i)) || i.action === 'updated')
    .map((i) => (i.action === 'new' ? `new: ${name(i)} (${i.candidate.subjects.join(', ') || 'no subjects'})` : `${name(i)}: ${i.changes.map((ch) => `${ch.field} ${ch.from || '—'} → ${ch.to || '—'}`).join('; ')}`));
  const ambiguous = plan.items.filter((i) => i.action === 'ambiguous').map(name);
  // Nobody is here to pick between two students: those rows wait for the Import page.
  const excluded = plan.items.flatMap((i, idx) => (i.action === 'ambiguous' || skipNew(i) ? [idx] : []));
  const skippedDiscontinued = plan.items.filter(skipNew).length;
  const commit = apply ? await commitImport({ centreId, plan, excluded }) : undefined;
  const notInKsis = await syncNotInKsis(centreId, onHoldNames(rows), apply);
  return { centre: c.name, applied: apply, counts: plan.counts, commit, notInKsis, changes, ambiguous, skippedDiscontinued };
}

// ─── The schedule ────────────────────────────────────────────────────────────────

/** The same day next month (the 31st becomes the month's last day). */
export function nextMonth(from: Date): Date {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/** The first monthly date after `now`, keeping the day of the month the schedule started on. */
export function nextDue(scheduled: Date, now: Date): Date {
  let next = scheduled > now ? now : scheduled;
  do next = nextMonth(next);
  while (next <= now);
  return next;
}

/**
 * Makes sure every configured centre has a schedule row. A centre seen for the first
 * time is due at `firstRunAt` (default: now).
 */
export async function ensureSchedules(firstRunAt = new Date()) {
  const centres = await db.select({ id: centreT.id, name: centreT.name }).from(centreT);
  for (const src of ROSTER_SOURCES) {
    const c = centres.find((x) => x.name === src.centreName);
    if (!c) continue;
    await db
      .insert(rosterSync)
      .values({ centreId: c.id, fileId: src.fileId, nextRunAt: firstRunAt })
      .onConflictDoUpdate({ target: rosterSync.centreId, set: { fileId: src.fileId } });
  }
}

/** One centre's run, recorded. A success moves it a month on; a failure is retried at the next check. */
export async function runOne(centreId: string, opts: { file?: Buffer; now?: Date } = {}): Promise<SyncResult | { centre: string; error: string }> {
  const now = opts.now ?? new Date();
  const [s] = await db.select().from(rosterSync).where(eq(rosterSync.centreId, centreId));
  if (!s) throw new Error('No roster sync is set up for this centre');
  try {
    const result = await syncCentre(centreId, opts.file ?? (await fetchSheet(s.fileId)), true);
    await db
      .update(rosterSync)
      .set({ lastRunAt: now, lastStatus: 'ok', lastResult: result, nextRunAt: nextDue(s.nextRunAt, now) })
      .where(eq(rosterSync.centreId, centreId));
    return result;
  } catch (err) {
    const error = (err as Error).message;
    await db.update(rosterSync).set({ lastRunAt: now, lastStatus: 'failed', lastResult: { error } }).where(eq(rosterSync.centreId, centreId));
    const [c] = await db.select({ name: centreT.name }).from(centreT).where(eq(centreT.id, centreId));
    return { centre: c?.name ?? centreId, error };
  }
}

/** Every centre whose month is up. Called once a day by the cron; does nothing on other days. */
export async function runDueSyncs(now = new Date()) {
  await ensureSchedules(now);
  const due = await db.select().from(rosterSync).where(lte(rosterSync.nextRunAt, now));
  const results = [];
  for (const s of due) results.push(await runOne(s.centreId, { now }));
  return results;
}
