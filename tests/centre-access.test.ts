import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { userCentreAccess } from '@/db/schema';
import { hashPassword } from '@/lib/auth/password';
import { signIn } from '@/lib/auth/sign-in';
import {
  canUseCentre,
  centresFor,
  landingAfterSignIn,
  pathAfterSwitch,
  resolveSession,
  shortCentreName,
  switchedClaims,
} from '@/lib/auth/centre-access';
import { createSessionToken, readSessionToken } from '@/lib/auth/session';
import { asDb, createTestDb, makeCentre, makeUser, type TestDb } from './helpers/db';

let db: TestDb;
let cleanup: () => Promise<void>;

type Row = Awaited<ReturnType<typeof makeCentre>>;
type U = Awaited<ReturnType<typeof makeUser>>;
let north: Row;
let mason: Row;
let anderson: Row;
let owner: U;
let masonOwn: U;
let assistant: U;
let andersonInstructor: U;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  north = await makeCentre(db, { name: 'Kumon of Liberty Township - North' });
  mason = await makeCentre(db, { name: 'Kumon of Mason West' });
  anderson = await makeCentre(db, { name: 'Kumon of Anderson' });
  owner = await makeUser(db, north.id, { email: 'owner@example.com', passwordHash: await hashPassword('north-pass-1') });
  masonOwn = await makeUser(db, mason.id, { email: 'owner.mason@example.com', passwordHash: await hashPassword('mason-pass-2') });
  assistant = await makeUser(db, north.id, { role: 'assistant', name: 'Assistant' });
  andersonInstructor = await makeUser(db, anderson.id, { email: 'anderson@example.com' });
  // The owner's login is given Mason West too.
  await db.insert(userCentreAccess).values({ userId: owner.id, centreId: mason.id, grantedBy: 'test' });
});

afterAll(async () => {
  await cleanup();
});

describe('one login, several centres', () => {
  it('lists the login’s own centre first, then the ones it was given', async () => {
    const list = await centresFor(owner, asDb(db));
    expect(list.map((c) => c.id)).toEqual([north.id, mason.id]);
  });

  it('gives everyone else exactly their one centre', async () => {
    expect((await centresFor(assistant, asDb(db))).map((c) => c.id)).toEqual([north.id]);
    expect((await centresFor(masonOwn, asDb(db))).map((c) => c.id)).toEqual([mason.id]);
    expect((await centresFor(andersonInstructor, asDb(db))).map((c) => c.id)).toEqual([anderson.id]);
  });

  it('works in whichever of her centres the session names', async () => {
    expect((await resolveSession(owner.id, north.id, asDb(db)))?.centre.id).toBe(north.id);
    expect((await resolveSession(owner.id, mason.id, asDb(db)))?.centre.id).toBe(mason.id);
  });

  it('never reaches a centre the login was not given, whatever the session names', async () => {
    // A session naming Anderson lands back in her own centre, not in Anderson.
    const s = await resolveSession(owner.id, anderson.id, asDb(db));
    expect(s?.centre.id).toBe(north.id);
    expect(await canUseCentre(owner, anderson.id, asDb(db))).toBe(false);

    // Other centres' accounts are not widened by her link.
    expect((await resolveSession(masonOwn.id, north.id, asDb(db)))?.centre.id).toBe(mason.id);
    expect((await resolveSession(assistant.id, mason.id, asDb(db)))?.centre.id).toBe(north.id);
    expect((await resolveSession(andersonInstructor.id, north.id, asDb(db)))?.centre.id).toBe(anderson.id);
  });

  it('refuses to switch to a centre the login lacks', async () => {
    expect(await switchedClaims(owner.id, anderson.id, asDb(db))).toBeNull();
    expect(await switchedClaims(assistant.id, mason.id, asDb(db))).toBeNull();
    expect(await switchedClaims(masonOwn.id, north.id, asDb(db))).toBeNull();
    expect(await switchedClaims('00000000-0000-0000-0000-000000000000', north.id, asDb(db))).toBeNull();
  });

  it('switches to a centre the login has, and the new session names it', async () => {
    const claims = await switchedClaims(owner.id, mason.id, asDb(db));
    expect(claims).toEqual({ uid: owner.id, cid: mason.id, role: 'instructor' });

    // The cookie it becomes reads back as Mason West, and resolves to Mason West.
    const token = await createSessionToken(claims!, 'test-secret-at-least-32-characters-long');
    const read = await readSessionToken(token, 'test-secret-at-least-32-characters-long');
    expect(read?.cid).toBe(mason.id);
    expect((await resolveSession(read!.uid, read!.cid, asDb(db)))?.centre.name).toBe('Kumon of Mason West');

    // Switching back to her own centre is always allowed.
    expect((await switchedClaims(owner.id, north.id, asDb(db)))?.cid).toBe(north.id);
  });

  it('takes the centre away at once when the link is removed', async () => {
    const temp = await makeUser(db, north.id, { email: 'temp@example.com' });
    await db.insert(userCentreAccess).values({ userId: temp.id, centreId: mason.id, grantedBy: 'test' });
    expect((await resolveSession(temp.id, mason.id, asDb(db)))?.centre.id).toBe(mason.id);

    await db.delete(userCentreAccess).where(eq(userCentreAccess.userId, temp.id));
    // The old cookie still says Mason West; the database no longer agrees.
    expect((await resolveSession(temp.id, mason.id, asDb(db)))?.centre.id).toBe(north.id);
    expect(await switchedClaims(temp.id, mason.id, asDb(db))).toBeNull();
  });

  it('signs in as before: one account per password, at its own centre', async () => {
    const asOwner = await signIn('owner@example.com', 'north-pass-1', asDb(db));
    expect(asOwner.ok && asOwner.user.id).toBe(owner.id);
    expect(asOwner.ok && asOwner.user.centreId).toBe(north.id);

    const single = await signIn('anderson@example.com', 'password123', asDb(db));
    expect(single.ok && single.user.centreId).toBe(anderson.id);

    // The Mason West account of her own is untouched by the link.
    const asMason = await signIn('owner.mason@example.com', 'mason-pass-2', asDb(db));
    expect(asMason.ok && asMason.user.id).toBe(masonOwn.id);
    expect((await signIn('owner@example.com', 'mason-pass-2', asDb(db))).ok).toBe(false);
  });

  it('still lets one address hold an account at two centres, told apart by password', async () => {
    const a = await makeUser(db, north.id, { email: 'both@example.com', passwordHash: await hashPassword('pass-north-x') });
    const b = await makeUser(db, mason.id, { email: 'both@example.com', passwordHash: await hashPassword('pass-mason-y') });
    const one = await signIn('both@example.com', 'pass-north-x', asDb(db));
    const two = await signIn('both@example.com', 'pass-mason-y', asDb(db));
    expect(one.ok && one.user.id).toBe(a.id);
    expect(two.ok && two.user.id).toBe(b.id);
    // Neither account was given the other centre, so each stays where it is.
    expect((await resolveSession(a.id, mason.id, asDb(db)))?.centre.id).toBe(north.id);
    expect((await resolveSession(b.id, north.id, asDb(db)))?.centre.id).toBe(mason.id);
  });
});

describe('landing after a switch', () => {
  it.each([
    ['/students', '/students'],
    ['/timesheets/unmatched', '/timesheets/unmatched'],
    ['/students/0b9f3c1e-2a4d-4e5f-8a6b-7c8d9e0f1a2b', '/students'],
    ['/timesheets/0b9f3c1e-2a4d-4e5f-8a6b-7c8d9e0f1a2b', '/timesheets'],
    ['/timesheets?upload=1#x', '/timesheets'],
    ['/', '/floor'],
    ['', '/floor'],
    [null, '/floor'],
    ['//evil.example.com/x', '/floor'],
    ['https://evil.example.com', '/floor'],
    ['/kiosk', '/floor'],
    ['/api/timesheets/upload', '/floor'],
  ])('%s → %s', (from, to) => {
    expect(pathAfterSwitch(from)).toBe(to);
  });

  it('shortens the centre names for the header', () => {
    expect(shortCentreName('Kumon of Mason West')).toBe('Mason West');
    expect(shortCentreName('Kumon of Liberty Township - North')).toBe('Liberty Township - North');
    expect(shortCentreName('Test Centre')).toBe('Test Centre');
  });
});

describe('choosing a centre at sign-in', () => {
  it('sends a login with two centres to the chooser first', () => {
    expect(landingAfterSignIn('instructor', 2, '/floor')).toBe('/choose-centre');
    expect(landingAfterSignIn('instructor', 2, '/timesheets')).toBe('/choose-centre?next=%2Ftimesheets');
  });

  it('sends everyone else straight on, as before', () => {
    expect(landingAfterSignIn('instructor', 1, '/floor')).toBe('/floor');
    expect(landingAfterSignIn('assistant', 2, '/floor')).toBe('/floor');
    expect(landingAfterSignIn('instructor', 1, '/students')).toBe('/students');
  });
});
