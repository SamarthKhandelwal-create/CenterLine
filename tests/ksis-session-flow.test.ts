import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { claimSession, startSession } from '@/lib/ksis/jobs';
import { createTestDb, makeCentre, type TestDb } from './helpers/db';

/**
 * Which work a centre computer may pick up, and how a finished window gives the one
 * helper back when the other centre needs it.
 */
let db: TestDb;
let cleanup: () => Promise<void>;
let liberty: { id: string; name: string };
let mason: { id: string; name: string };
let anderson: { id: string; name: string };
let runnerWas: string | undefined;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  (globalThis as { __centerlineDb?: unknown }).__centerlineDb = db;
  process.env.KSIS_BOT_SECRET ||= 'test-secret-for-ksis-session-flow';
  // Take the helper path: without this startSession spawns a real KSIS bot process.
  runnerWas = process.env.KSIS_RUNNER;
  process.env.KSIS_RUNNER = 'helper';
  liberty = await makeCentre(db, { name: 'Kumon of Liberty Township - North' });
  mason = await makeCentre(db, { name: 'Kumon of Mason West' });
  anderson = await makeCentre(db, { name: 'Kumon of Anderson' });
});

afterAll(async () => {
  delete (globalThis as { __centerlineDb?: unknown }).__centerlineDb;
  if (runnerWas === undefined) delete process.env.KSIS_RUNNER;
  else process.env.KSIS_RUNNER = runnerWas;
  await cleanup();
});

const clearJobs = () => db.delete(schema.ksisJob);

/** A session waiting for a centre computer to pick it up. */
const waiting = (c: { id: string }) =>
  db.insert(schema.ksisJob).values({ centreId: c.id, mode: 'enter', startedBy: 'CenterLine', status: 'requested', log: [] });

describe('which work a centre computer picks up', () => {
  it('skips a centre its KSIS sign-in cannot open', async () => {
    await clearJobs();
    await waiting(anderson);
    expect(await claimSession('DESKTOP', [liberty.name, mason.name])).toBeNull();
    // And leaves it alone rather than failing it, in case another computer can do it.
    const [job] = await db.select().from(schema.ksisJob);
    expect(job?.status).toBe('requested');
  });

  it('takes a centre it can open', async () => {
    await clearJobs();
    await waiting(mason);
    expect((await claimSession('DESKTOP', [liberty.name, mason.name]))?.centreId).toBe(mason.id);
  });

  it('ignores the case and spacing the helper was configured with', async () => {
    await clearJobs();
    await waiting(mason);
    expect((await claimSession('DESKTOP', ['  kumon of MASON west  ']))?.centreId).toBe(mason.id);
  });

  it('an older helper, naming no centres, still takes anything', async () => {
    await clearJobs();
    await waiting(anderson);
    expect((await claimSession('DESKTOP'))?.centreId).toBe(anderson.id);
  });

  it('passes over the centre it cannot open and takes the one it can', async () => {
    await clearJobs();
    await waiting(anderson);
    await waiting(mason);
    expect((await claimSession('DESKTOP', [mason.name]))?.centreId).toBe(mason.id);
  });
});

describe('a finished window gives the helper back', () => {
  it('a watching session is asked to stop when the other centre needs it', async () => {
    await clearJobs();
    const held = await startSession(mason.id, mason.name, 'CenterLine', 'enter', 'http://x');
    await db.update(schema.ksisJob).set({ status: 'watching' }).where(eq(schema.ksisJob.id, held.id));
    await expect(startSession(liberty.id, liberty.name, 'CenterLine', 'enter', 'http://x')).rejects.toThrow(/finishing/i);
    const [after] = await db.select().from(schema.ksisJob).where(eq(schema.ksisJob.id, held.id));
    expect(after?.stopRequested).toBe(true);
  });
});
