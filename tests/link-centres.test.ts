import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from '@/db/schema';
import { splitSqlStatements } from '@/db/migrate';
import { applyLink, describePlan, planLink } from '@/lib/auth/link-centres';
import { asDb, createTestDb, makeCentre, makeUser, type TestDb } from './helpers/db';

let db: TestDb;
let cleanup: () => Promise<void>;
let north: Awaited<ReturnType<typeof makeCentre>>;
let mason: Awaited<ReturnType<typeof makeCentre>>;
let owner: Awaited<ReturnType<typeof makeUser>>;

const NORTH = 'Kumon of Liberty Township - North';
const MASON = 'Kumon of Mason West';
const LIBERTY = 'Kumon of Liberty Township';
const ANDERSON = 'Kumon of Anderson';

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  north = await makeCentre(db, { name: NORTH });
  mason = await makeCentre(db, { name: MASON });
  const liberty = await makeCentre(db, { name: LIBERTY });
  const anderson = await makeCentre(db, { name: ANDERSON });
  owner = await makeUser(db, north.id, { email: 'sonam@example.com', name: 'Sonam' });
  await makeUser(db, mason.id, { email: 'sonam.mason@example.com', name: 'Sonam' });
  await makeUser(db, liberty.id, { email: 'sonam.liberty@example.com', name: 'Sonam' });
  await makeUser(db, anderson.id, { email: 'anderson-owner@example.com' });
  await makeUser(db, north.id, { email: 'helper@example.com', role: 'assistant' });
});

afterAll(async () => {
  await cleanup();
});

async function grants(userId: string) {
  const rows = await db.select().from(schema.userCentreAccess).where(eq(schema.userCentreAccess.userId, userId));
  return rows.map((r) => r.centreId).sort();
}

describe('linking a login to more than one centre', () => {
  it('plans without writing anything', async () => {
    const result = await planLink(asDb(db), { email: 'Sonam@Example.com', centreNames: [NORTH, MASON] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.login.id).toBe(owner.id);
    expect(result.plan.already.map((c) => c.name)).toEqual([NORTH]);
    expect(result.plan.grant.map((c) => c.name)).toEqual([MASON]);
    expect(describePlan(result.plan)).toContain(`will add     "${MASON}"`);
    expect(await grants(owner.id)).toEqual([]);
  });

  it('applies once, and running it again changes nothing', async () => {
    const first = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: [NORTH, MASON] });
    if (!first.ok) throw new Error(first.error);
    expect(await applyLink(asDb(db), first.plan, 'test')).toBe(1);
    expect(await grants(owner.id)).toEqual([mason.id]);

    const again = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: [NORTH, MASON] });
    if (!again.ok) throw new Error(again.error);
    expect(again.plan.grant).toEqual([]);
    expect(describePlan(again.plan)).toContain('Nothing to add');
    expect(await applyLink(asDb(db), again.plan, 'test')).toBe(0);
    // Even a stale plan does not duplicate the row.
    expect(await applyLink(asDb(db), first.plan, 'test')).toBe(0);
    expect(await grants(owner.id)).toEqual([mason.id]);
  });

  it('refuses Anderson unless it is explicitly allowed', async () => {
    const refused = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: [NORTH, ANDERSON] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain('separate business');

    const allowed = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: [NORTH, ANDERSON], includeAnderson: true });
    expect(allowed.ok).toBe(true);
    // Planning wrote nothing.
    expect(await grants(owner.id)).toEqual([mason.id]);
  });

  it('wants full centre names, and lists the real ones when a name is wrong', async () => {
    const r = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: ['Mason'] });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('No centre is called "Mason"');
      expect(r.error).toContain(MASON);
    }
    // Case, spacing and dash style do not matter.
    const loose = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: ['kumon of liberty  township – north'] });
    expect(loose.ok && loose.plan.already[0]?.id).toBe(north.id);
    // The plain Liberty centre is a different centre, not a near-miss of North.
    const plain = await planLink(asDb(db), { email: 'sonam@example.com', centreNames: [LIBERTY] });
    expect(plain.ok && plain.plan.grant[0]?.name).toBe(LIBERTY);
  });

  it('refuses unknown addresses and assistant accounts', async () => {
    expect((await planLink(asDb(db), { email: 'nobody@example.com', centreNames: [MASON] })).ok).toBe(false);
    const a = await planLink(asDb(db), { email: 'helper@example.com', centreNames: [MASON] });
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.error).toContain('assistant');
  });

  it('asks which account is the login when the address has one at two centres', async () => {
    await makeUser(db, north.id, { email: 'two@example.com' });
    const atMason = await makeUser(db, mason.id, { email: 'two@example.com' });
    const r = await planLink(asDb(db), { email: 'two@example.com', centreNames: [NORTH, MASON] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('--login-centre');

    const chosen = await planLink(asDb(db), { email: 'two@example.com', centreNames: [NORTH, MASON], loginCentre: MASON });
    expect(chosen.ok).toBe(true);
    if (!chosen.ok) return;
    expect(chosen.plan.login.id).toBe(atMason.id);
    expect(chosen.plan.grant.map((c) => c.id)).toEqual([north.id]);
    expect(chosen.plan.notes.join(' ')).toContain('also has its own account');
  });
});

/**
 * The script itself, against a PGlite database in a temporary folder — never anything
 * else. TARGET_DATABASE_URL is set to empty so a developer's .env.local cannot point it
 * at a real database.
 */
describe('scripts/link-centres.ts', () => {
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'centerline-link-'));
    const client = new PGlite(dir);
    const local = drizzle(client, { schema, casing: 'snake_case' });
    await migrate(local, { migrationsFolder: join(process.cwd(), 'db', 'migrations') });
    for (const s of splitSqlStatements(readFileSync(join(process.cwd(), 'db', 'views.sql'), 'utf8'))) {
      await local.execute(sql.raw(s));
    }
    const [n] = await local.insert(schema.centre).values({ name: NORTH }).returning();
    await local.insert(schema.centre).values({ name: MASON });
    await local.insert(schema.centre).values({ name: ANDERSON });
    await local.insert(schema.user).values({ centreId: n!.id, email: 'sonam@example.com', passwordHash: 'x', role: 'instructor', name: 'Sonam' });
    await client.close();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(...args: string[]): { code: number; out: string } {
    const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    try {
      const out = execFileSync(process.execPath, [tsx, 'scripts/link-centres.ts', ...args], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${dir}`, DATABASE_DRIVER: 'pglite', TARGET_DATABASE_URL: '' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, out };
    } catch (err) {
      const e = err as { status: number; stdout: string; stderr: string };
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  }

  async function grantCount(): Promise<number> {
    const client = new PGlite(dir);
    try {
      const r = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM user_centre_access');
      return r.rows[0]!.n;
    } finally {
      await client.close();
    }
  }

  it('is a dry run unless --apply is given', async () => {
    const dry = run('sonam@example.com', NORTH, MASON);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('local PGlite');
    expect(dry.out).toContain('dry run');
    expect(dry.out).toContain(`will add     "${MASON}"`);
    expect(await grantCount()).toBe(0);
  }, 60_000);

  it('writes with --apply, once', async () => {
    const applied = run('sonam@example.com', NORTH, MASON, '--apply');
    expect(applied.code).toBe(0);
    expect(applied.out).toContain('1 centre(s) added');
    expect(await grantCount()).toBe(1);

    const again = run('sonam@example.com', NORTH, MASON, '--apply');
    expect(again.code).toBe(0);
    expect(again.out).toContain('Nothing to add');
    expect(await grantCount()).toBe(1);
  }, 60_000);

  it('refuses Anderson and exits non-zero', async () => {
    const r = run('sonam@example.com', NORTH, ANDERSON, '--apply');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('separate business');
    expect(await grantCount()).toBe(1);
  }, 60_000);
});
