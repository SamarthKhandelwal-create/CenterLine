import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { buildQueue, recordBotResult, recordExtrasResult } from '@/lib/timesheets/service';
import { createTestDb, makeCentre, type TestDb } from './helpers/db';

/**
 * The time-and-comment pass, against a real Postgres: which rows already in KSIS get an
 * "extras only" item, and how the result is kept so a row is never done twice.
 */
let db: TestDb;
let cleanup: () => Promise<void>;
let centreId: string;
let uploadId: string;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  // lib/timesheets/service uses the app's shared connection; point it here.
  (globalThis as { __centerlineDb?: unknown }).__centerlineDb = db;
  centreId = (await makeCentre(db, { name: 'Kumon of Liberty Township' })).id;
  const [u] = await db.insert(schema.timesheetUpload).values({ centreId, fileName: 'scan.pdf', pdf: 'x', classDate: '2026-12-02', model: 'test' }).returning();
  uploadId = u!.id;
});

afterAll(async () => {
  delete (globalThis as { __centerlineDb?: unknown }).__centerlineDb;
  await cleanup();
});

let line = 0;
async function row(over: Partial<typeof schema.timesheetRow.$inferInsert> & { time?: string; comment?: string }) {
  const { time = '', comment = '', ...rest } = over;
  const raw = { line: ++line, name: 'Ava Stone', subject: 'M', levelSheet: 'C146', levelSheetCorrected: false, time, marks: '-----', marksIsSingleLine: false, comment, nameStruckThrough: false, unclear: [] };
  const [r] = await db
    .insert(schema.timesheetRow)
    .values({
      uploadId,
      centreId,
      page: 1,
      line,
      raw,
      classDate: '2026-12-02',
      subject: 'M',
      studentGuid: 'guid-ava',
      classId: 'class-1',
      studentName: 'Ava Stone',
      status: 'entered',
      ksisPlan: { kind: 'write', date: '2026-12-02', row: 5, level: 'C', from: 146, to: 150, cells: [], warnings: [] },
      ...rest,
    })
    .returning();
  return r!;
}

describe('backfill of time and comment for rows already in KSIS', () => {
  it('queues an extras-only item for an entered row with a time or comment, on the day the grades went', async () => {
    const entered = await row({ time: '25', comment: 'did well' });
    const already = await row({ time: '30', status: 'already_entered' });
    const nothing = await row({});
    const done = await row({ time: '20', ksisExtras: { status: 'done', date: '2026-12-02', wrote: { time: 20 }, notes: [], at: '' } });
    const unclear = await row({ time: '25' });
    await db.update(schema.timesheetRow).set({ raw: { ...(unclear.raw as object), unclear: ['time'] } }).where(eq(schema.timesheetRow.id, unclear.id));

    const { items } = await buildQueue(centreId);
    const byId = new Map(items.map((i) => [i.rowId, i]));
    expect(byId.get(entered.id)?.extrasOnly).toEqual({ date: '2026-12-02' });
    expect(byId.get(entered.id)?.extras).toEqual({ time: 25, comment: 'did well', notes: [] });
    expect(byId.get(already.id)?.extras?.time).toBe(30);
    expect(byId.has(nothing.id)).toBe(false);
    expect(byId.has(done.id)).toBe(false);
    // An unclear time is not written, and with no comment there is nothing to add.
    expect(byId.has(unclear.id)).toBe(false);
  });

  it('never sends extras-only items to an older bot that did not ask for them', async () => {
    const r = await row({ time: '25' });
    expect((await buildQueue(centreId, false)).items.some((i) => i.rowId === r.id)).toBe(false);
    expect((await buildQueue(centreId, true)).items.some((i) => i.rowId === r.id)).toBe(true);
  });

  it('leaves out a row whose grades are waiting to be undone', async () => {
    const r = await row({ time: '25' });
    await db.insert(schema.ksisChange).values({ centreId, rowId: r.id, studentGuid: 'guid-ava', classId: 'class-1', studentName: 'Ava Stone', subject: 'M', cardDate: '2026-12-02', cardRow: 5, cells: [], backup: {}, status: 'undo_requested' });
    const { items } = await buildQueue(centreId);
    expect(items.some((i) => i.rowId === r.id)).toBe(false);
  });

  it('records the result once, adds what was typed to the KSIS change for Undo, and stops queueing the row', async () => {
    const r = await row({ time: '25', comment: 'tired' });
    const [change] = await db
      .insert(schema.ksisChange)
      .values({ centreId, rowId: r.id, studentGuid: 'guid-ava', classId: 'class-1', studentName: 'Ava Stone', subject: 'M', cardDate: '2026-12-02', cardRow: 5, cells: [{ col: 1, before: null, after: '***' }], backup: {} })
      .returning();
    expect(await recordExtrasResult(centreId, { rowId: r.id, date: '2026-12-02', status: 'done', wrote: { time: 25, comment: 'tired' }, notes: [] })).toEqual({ ok: true });
    const [after] = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.id, r.id));
    expect(after!.ksisExtras).toMatchObject({ status: 'done', wrote: { time: 25, comment: 'tired' } });
    const [c] = await db.select().from(schema.ksisChange).where(eq(schema.ksisChange.id, change!.id));
    expect(c!.extras).toEqual({ time: 25, comment: 'tired' });
    const { items, undos } = await buildQueue(centreId);
    expect(items.some((i) => i.rowId === r.id)).toBe(false);
    // A second report for the same row is refused.
    expect((await recordExtrasResult(centreId, { rowId: r.id, date: '2026-12-02', status: 'done', wrote: {}, notes: [] })).ok).toBe(false);
    expect(undos.some((u) => u.rowId === r.id)).toBe(false);
  });

  it('keeps a failed attempt too, with its reason on the row, so it is not retried every session', async () => {
    const r = await row({ time: '25' });
    await recordExtrasResult(centreId, { rowId: r.id, date: '2026-12-02', status: 'failed', wrote: {}, notes: ['Time and comment not added to KSIS: KSIS keeps the time pad greyed out on this card'] });
    const [after] = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.id, r.id));
    expect(after!.ksisExtras).toMatchObject({ status: 'failed' });
    expect(after!.warnings).toContain('Time and comment not added to KSIS: KSIS keeps the time pad greyed out on this card');
    expect((await buildQueue(centreId)).items.some((i) => i.rowId === r.id)).toBe(false);
  });
});

describe('a ready row entered with its time and comment', () => {
  it('carries the sheet extras in the queue and keeps what the bot typed with the change', async () => {
    const r = await row({ status: 'ready', ksisPlan: null, time: '25', comment: 'tired' });
    const item = (await buildQueue(centreId)).items.find((i) => i.rowId === r.id);
    expect(item?.extrasOnly).toBeUndefined();
    expect(item?.extras).toEqual({ time: 25, comment: 'tired', notes: [] });

    const plan = { kind: 'write' as const, row: 5, date: '2026-12-02', level: 'C', from: 146, to: 150, cells: [{ col: 6, value: '***' as const }], warnings: [] };
    await recordBotResult(centreId, {
      rowId: r.id,
      mode: 'enter',
      plan,
      change: { cardRow: 5, cardDate: '2026-12-02', cells: [{ col: 6, before: null, after: '***' }], backup: {} },
      extras: { status: 'done', wrote: { time: 25, comment: 'tired' }, notes: [] },
    });
    const [after] = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.id, r.id));
    expect(after!.status).toBe('entered');
    expect(after!.ksisExtras).toMatchObject({ status: 'done', date: '2026-12-02' });
    const [c] = await db.select().from(schema.ksisChange).where(eq(schema.ksisChange.rowId, r.id));
    expect(c!.extras).toEqual({ time: 25, comment: 'tired' });
    await db.update(schema.ksisChange).set({ status: 'undo_requested' }).where(eq(schema.ksisChange.id, c!.id));
    const undo = (await buildQueue(centreId)).undos.find((u) => u.rowId === r.id);
    expect(undo?.extras).toEqual({ time: 25, comment: 'tired' });
  });

  it('leaves a row entered by an older bot (no extras report) for the backfill', async () => {
    const r = await row({ status: 'ready', ksisPlan: null, time: '15' });
    const plan = { kind: 'already_entered' as const, row: 5, date: '2026-12-03', warnings: [] };
    await recordBotResult(centreId, { rowId: r.id, mode: 'enter', plan });
    const item = (await buildQueue(centreId)).items.find((i) => i.rowId === r.id);
    expect(item?.extrasOnly).toEqual({ date: '2026-12-03' });
  });
});
