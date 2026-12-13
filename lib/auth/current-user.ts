import 'server-only';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { centre as centreT } from '@/db/schema';
import { env } from '@/lib/env';
import { resolveSession } from './centre-access';
import { KIOSK_COOKIE, SESSION_COOKIE, readKioskToken, readSessionToken } from './session';
import type { Centre, User, UserRole } from '@/db/schema';

export type Session = { user: User; centre: Centre };

/**
 * Reads the signed cookie, then re-reads the user from the database. Middleware
 * trusts the cookie for routing; every mutation calls this, so a role change or a
 * deleted user takes effect on the next write regardless of cookie contents.
 *
 * `centre` is the centre the person is working in now: their own, or another they were
 * given and switched to in the header (the cookie's `cid`). The switch is re-checked
 * against the database here (lib/auth/centre-access.ts), so every page and action that
 * reads `centre` from this is limited to centres the account really has.
 */
export const getSession = cache(async (): Promise<Session | null> => {
  const jar = await cookies();
  const claims = await readSessionToken(jar.get(SESSION_COOKIE)?.value, env.SESSION_SECRET);
  if (!claims) return null;
  return resolveSession(claims.uid, claims.cid);
});

export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session) redirect('/login');
  return session;
}

export async function requireInstructor(): Promise<Session> {
  const session = await requireSession();
  if (session.user.role !== 'instructor') redirect('/floor');
  return session;
}

export type KioskDevice = {
  centre: Centre;
  label: string;
  /**
   * The role of whoever enrolled the tablet. Null on devices enrolled before the token
   * carried it. Staff clocking is offered only where this is `instructor`, so a tablet
   * an assistant set up runs the student screen and nothing else.
   */
  enrolledByRole: UserRole | null;
};

/** The kiosk is authorised by a device cookie, never by a staff login. */
export const getKioskDevice = cache(async (): Promise<KioskDevice | null> => {
  const jar = await cookies();
  const claims = await readKioskToken(jar.get(KIOSK_COOKIE)?.value, env.KIOSK_SECRET);
  if (!claims) return null;
  const rows = await db.select().from(centreT).where(eq(centreT.id, claims.cid)).limit(1);
  const centre = rows[0];
  if (!centre) return null;
  return { centre, label: claims.label, enrolledByRole: claims.role ?? null };
});

export async function getKioskCentre(): Promise<Centre | null> {
  return (await getKioskDevice())?.centre ?? null;
}
