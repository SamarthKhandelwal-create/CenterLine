import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { claimSession } from '@/lib/ksis/jobs';
import { POST } from '@/app/api/ksis/claim/route';
import { createTestDb, makeCentre, type TestDb } from './helpers/db';

/**
 * Rows can end up ready with no session to run them: a session is started by the thing
 * that makes the work, and that moment can fall while the centre's own session is still
 * live, when none can start. Nothing came back for those rows afterwards and they sat
 * ready for ever — a real run left 31 of them waiting behind a button. The helper asking
 * for work is the one event that repeats, so it is where the stall gets noticed.
 */
let db: TestDb;
let cleanup: () => Promise<void>;
let mason: { id: string; name: string };
let runnerWas: string | undefined;

const SECRET = 'test-secret-for-claim-sweep';

const ask = (centres?: string[]) =>
  POST(
    new Request('https://centerline.test/api/ksis/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ helper: 'centre-pc', ...(centres ? { centres } : {}) }),
    }),
  );

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  (globalThis as { __centerlineDb?: unknown }).__centerlineDb = db;
  process.env.KSIS_BOT_SECRET = SECRET;
  process.env.APP_URL ||= 'https://centerline.test';
  runnerWas = process.env.KSIS_RUNNER;
  process.env.KSIS_RUNNER = 'helper';
  mason = await makeCentre(db, { name: 'Kumon of Mason West' });
});

afterAll(async () => {
  delete (globalThis as { __centerlineDb?: unknown }).__centerlineDb;
  if (runnerWas === undefined) delete process.env.KSIS_RUNNER;
  else process.env.KSIS_RUNNER = runnerWas;
  await cleanup();
});

async function readyRow(centreId: string) {
  const [u] = await db
    .insert(schema.timesheetUpload)
    .values({ centreId, fileName: 'scan.pdf', pdf: 'x', classDate: '2026-12-22', model: 'test' })
    .returning();
  await db.insert(schema.timesheetRow).values({
    uploadId: u!.id,
    centreId,
    page: 1,
    line: 1,
    raw: { line: 1, name: 'Patel Ved', subject: 'M', levelSheet: 'C 141', levelSheetCorrected: false, time: '10', marks: '90', marksIsSingleLine: false, comment: '', nameStruckThrough: false, unclear: [] },
    classDate: '2026-12-22',
    status: 'ready',
    studentGuid: 'g-ved',
    classId: 'class-1',
    studentName: 'Patel Ved',
    subject: 'M',
    levelSheet: 'C 141',
    marks: '90',
    issues: [],
    warnings: [],
    candidates: [],
    shortlist: [],
  });
}

describe('a helper asking for work', () => {
  it('gets nothing when there is nothing to do', async () => {
    expect((await (await ask()).json()).job).toBeNull();
  });

  it('is given a session for rows left ready with nobody running them', async () => {
    await readyRow(mason.id);
    // Nothing has been requested: without the sweep this is where the rows would sit.
    expect(await claimSession('someone-else')).toBeNull();

    const { job } = await (await ask()).json();
    expect(job?.centreId).toBe(mason.id);
    expect(job?.centreName).toBe('Kumon of Mason West');
  });

  it('leaves work at a centre this helper KSIS cannot open', async () => {
    const other = await makeCentre(db, { name: 'Kumon of Anderson' });
    await db.update(schema.ksisJob).set({ status: 'stopped' }).where(eq(schema.ksisJob.centreId, mason.id));
    await readyRow(other.id);

    const { job } = await (await ask(['Kumon of Mason West'])).json();
    expect(job?.centreId).not.toBe(other.id);
  });
});
