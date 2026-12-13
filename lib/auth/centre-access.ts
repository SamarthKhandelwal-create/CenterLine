import 'server-only';
import { and, asc, eq } from 'drizzle-orm';
import { db as defaultDb, type Db } from '@/db';
import { centre as centreT, user as userT, userCentreAccess } from '@/db/schema';
import type { Centre, User } from '@/db/schema';

/**
 * Which centres an account may work in, and which one it is working in now.
 *
 * Every account belongs to one centre (`user.centre_id`), its home. An owner who runs
 * two centres can also be given the other one (user_centre_access, granted by
 * scripts/link-centres.ts). The centre she is looking at is kept in her signed session
 * cookie, but the cookie is only a request: it is checked against the database here on
 * every page and every action, so nobody reaches a centre they were not given, even
 * with an old cookie from before the access was taken away.
 */

export type CentreChoice = Pick<Centre, 'id' | 'name'>;

/** The account's own centre first, then the others it was given, by name. */
export async function centresFor(user: Pick<User, 'id' | 'centreId'>, db: Db = defaultDb): Promise<Centre[]> {
  const [home] = await db.select().from(centreT).where(eq(centreT.id, user.centreId));
  const granted = await db
    .select({ centre: centreT })
    .from(userCentreAccess)
    .innerJoin(centreT, eq(centreT.id, userCentreAccess.centreId))
    .where(eq(userCentreAccess.userId, user.id))
    .orderBy(asc(centreT.name));
  const others = granted.map((g) => g.centre).filter((c) => c.id !== user.centreId);
  return home ? [home, ...others] : others;
}

/** The one check that matters: may this account act on this centre? */
export async function canUseCentre(
  user: Pick<User, 'id' | 'centreId'>,
  centreId: string,
  db: Db = defaultDb,
): Promise<boolean> {
  if (centreId === user.centreId) return true;
  const [row] = await db
    .select({ centreId: userCentreAccess.centreId })
    .from(userCentreAccess)
    .where(and(eq(userCentreAccess.userId, user.id), eq(userCentreAccess.centreId, centreId)))
    .limit(1);
  return !!row;
}

/**
 * The signed-in account and the centre it is working in. `wantedCentreId` is the
 * centre named in the session cookie. When the account no longer has that centre (the
 * access was removed while she was signed in), she lands back in her own centre rather
 * than being signed out — her own centre is always hers.
 */
export async function resolveSession(
  userId: string,
  wantedCentreId: string,
  db: Db = defaultDb,
): Promise<{ user: User; centre: Centre } | null> {
  const [row] = await db
    .select({ user: userT, centre: centreT })
    .from(userT)
    .innerJoin(centreT, eq(centreT.id, userT.centreId))
    .where(eq(userT.id, userId))
    .limit(1);
  if (!row) return null;
  if (wantedCentreId === row.user.centreId) return row;

  const [other] = await db
    .select({ centre: centreT })
    .from(userCentreAccess)
    .innerJoin(centreT, eq(centreT.id, userCentreAccess.centreId))
    .where(and(eq(userCentreAccess.userId, userId), eq(userCentreAccess.centreId, wantedCentreId)))
    .limit(1);
  return other ? { user: row.user, centre: other.centre } : row;
}

/**
 * What the session cookie should say after switching to `centreId`, or null when this
 * account may not use that centre. The role is read fresh from the account, never
 * carried over from the old cookie.
 */
export async function switchedClaims(
  userId: string,
  centreId: string,
  db: Db = defaultDb,
): Promise<{ uid: string; cid: string; role: User['role'] } | null> {
  const [user] = await db.select().from(userT).where(eq(userT.id, userId)).limit(1);
  if (!user) return null;
  if (!(await canUseCentre(user, centreId, db))) return null;
  return { uid: user.id, cid: centreId, role: user.role };
}

/**
 * Where to land after switching centre. The same screen where that makes sense — the
 * students list stays the students list — but a page about one particular student or
 * one particular scan belongs to the centre being left, so it goes up to its list.
 */
export function pathAfterSwitch(from: string | null | undefined): string {
  if (!from || !from.startsWith('/') || from.startsWith('//')) return '/floor';
  const path = from.split(/[?#]/)[0]!;
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return '/floor';
  // The kiosk and sign-in screens are not part of the app's pages.
  if (['kiosk', 'login', 'api'].includes(parts[0]!)) return '/floor';
  // /students/<id>, /timesheets/<id>: one record at the old centre.
  const looksLikeId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
  const firstId = parts.findIndex(looksLikeId);
  const kept = firstId === -1 ? parts : parts.slice(0, firstId);
  return kept.length ? `/${kept.join('/')}` : '/floor';
}

/**
 * Where sign-in lands. Someone who runs more than one centre picks one first, as if
 * choosing which account to use (app/choose-centre), and is then sent on to
 * `destination`. Everyone else goes straight there, as before.
 */
export function landingAfterSignIn(role: User['role'], centreCount: number, destination: string): string {
  if (role !== 'instructor' || centreCount < 2) return destination;
  return destination === '/floor' ? '/choose-centre' : `/choose-centre?next=${encodeURIComponent(destination)}`;
}

/** "Kumon of Mason West" reads as "Mason West" in the header, where space is short. */
export function shortCentreName(name: string): string {
  const short = name.replace(/^\s*kumon\s+(of\s+)?/i, '').trim();
  return short || name;
}
