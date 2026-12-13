'use server';

import { revalidatePath } from 'next/cache';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { ksisAlias, ksisChange, timesheetRow, timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { autoEnter } from '@/lib/ksis/auto';
import { applyNote, cancelUndo, editRow, requestUndo, revertRow, saveNicknames, saveNonStudents, saveTransfers, setIgnored, type RowEdit } from '@/lib/timesheets/service';

// Every action here re-checks that the caller is the centre's instructor, on the
// server, whatever the page showed them.

type Result = { error?: string };

function clean(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  const s = String(v ?? '').trim();
  return s === '' ? null : s;
}

async function run(uploadId: string, fn: (centreId: string, actor: string) => Promise<unknown>): Promise<Result> {
  const { centre, user } = await requireInstructor();
  try {
    await fn(centre.id, user.name);
  } catch (err) {
    return { error: (err as Error).message };
  }
  // A fixed row goes in without anyone pressing anything.
  await autoEnter(centre, user.name);
  revalidatePath(`/timesheets/${uploadId}`);
  revalidatePath('/timesheets');
  revalidatePath('/timesheets/history');
  return {};
}

/**
 * Deletes a scan and its rows (a sheet read into the wrong centre, or uploaded twice).
 * Refused once anything from it went into KSIS: that history is what Undo works from.
 */
export async function deleteScan(uploadId: string): Promise<Result> {
  const { centre } = await requireInstructor();
  const [upload] = await db
    .select({ id: timesheetUpload.id })
    .from(timesheetUpload)
    .where(and(eq(timesheetUpload.id, uploadId), eq(timesheetUpload.centreId, centre.id)));
  if (!upload) return { error: 'That scan is not in this centre.' };
  const rows = db.select({ id: timesheetRow.id }).from(timesheetRow).where(eq(timesheetRow.uploadId, uploadId));
  const [inKsis] = await db.select({ id: ksisChange.id }).from(ksisChange).where(inArray(ksisChange.rowId, rows)).limit(1);
  const [entered] = await db
    .select({ id: timesheetRow.id })
    .from(timesheetRow)
    .where(and(eq(timesheetRow.uploadId, uploadId), eq(timesheetRow.status, 'entered')))
    .limit(1);
  if (inKsis || entered) return { error: 'Some rows from this scan are already in KSIS, so it cannot be deleted.' };
  // Rows, versions and the Not in KSIS list go with it (foreign keys cascade).
  await db.delete(timesheetUpload).where(eq(timesheetUpload.id, uploadId));
  revalidatePath('/timesheets');
  revalidatePath('/timesheets/unmatched');
  return {};
}

export async function saveRow(uploadId: string, rowId: string, edit: RowEdit): Promise<Result> {
  return run(uploadId, (centreId, actor) =>
    editRow(
      centreId,
      rowId,
      {
        chosenGuid: clean(edit.chosenGuid),
        subject: clean(edit.subject),
        levelSheet: clean(edit.levelSheet),
        marks: clean(edit.marks),
        allPerfect: edit.allPerfect,
        targetDate: clean(edit.targetDate),
        allowPartial: edit.allowPartial,
      },
      actor,
    ),
  );
}

/** The instructor's plain-English note on a row, turned into the fix it describes. */
export async function noteRow(uploadId: string, rowId: string, note: string): Promise<{ error?: string; done?: string }> {
  const { centre, user } = await requireInstructor();
  if (!note.trim()) return { error: 'Write what is right about this row.' };
  try {
    const done = await applyNote(centre.id, rowId, note.trim(), user.name);
    await autoEnter(centre, user.name);
    revalidatePath(`/timesheets/${uploadId}`);
    return { done };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export async function ignoreRow(uploadId: string, rowId: string, ignored: boolean): Promise<Result> {
  return run(uploadId, (centreId, actor) => setIgnored(centreId, rowId, ignored, actor));
}

export async function revertToVersion(uploadId: string, rowId: string, version: number): Promise<Result> {
  return run(uploadId, (centreId, actor) => revertRow(centreId, rowId, version, actor));
}

export async function undoInKsis(uploadId: string, rowId: string): Promise<Result> {
  return run(uploadId, (centreId, actor) => requestUndo(centreId, rowId, actor));
}

export async function cancelUndoInKsis(uploadId: string, rowId: string): Promise<Result> {
  return run(uploadId, (centreId, actor) => cancelUndo(centreId, rowId, actor));
}

export async function setClassDate(uploadId: string, classDate: string): Promise<void> {
  const { centre } = await requireInstructor();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(classDate)) return;
  await db
    .update(timesheetUpload)
    .set({ classDate })
    .where(and(eq(timesheetUpload.id, uploadId), eq(timesheetUpload.centreId, centre.id)));
  revalidatePath(`/timesheets/${uploadId}`);
}

/** The instructor's list of students who are not in KSIS, one per line. */
export async function setNonStudents(text: string): Promise<{ saved: number }> {
  const { centre, user } = await requireInstructor();
  const saved = await saveNonStudents(centre.id, text, user.name);
  revalidatePath('/timesheets/unmatched');
  revalidatePath('/timesheets');
  return { saved };
}

export async function setTransfers(targetCentreId: string, text: string): Promise<{ saved: number; moved: number; error?: string }> {
  const { centre, user } = await requireInstructor();
  try {
    const res = await saveTransfers(centre.id, targetCentreId, text, user.name);
    revalidatePath('/timesheets/unmatched');
    revalidatePath('/timesheets');
    await autoEnter(centre, user.name);
    return res;
  } catch (err) {
    return { saved: 0, moved: 0, error: (err as Error).message };
  }
}

export async function setNicknames(text: string): Promise<{ saved: number; problems: string[] }> {
  const { centre, user } = await requireInstructor();
  const res = await saveNicknames(centre.id, text, user.name);
  revalidatePath('/timesheets/unmatched');
  revalidatePath('/timesheets');
  await autoEnter(centre, user.name);
  return res;
}

export async function forgetSpelling(written: string): Promise<void> {
  const { centre } = await requireInstructor();
  await db.delete(ksisAlias).where(and(eq(ksisAlias.centreId, centre.id), eq(ksisAlias.written, written)));
  revalidatePath('/timesheets');
}
