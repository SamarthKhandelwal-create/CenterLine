import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { pathAfterSwitch, switchedClaims } from '@/lib/auth/centre-access';
import { SESSION_COOKIE, readSessionToken, signToken } from '@/lib/auth/session';
import { env } from '@/lib/env';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Switches the centre the signed-in person is working in (the header's centre buttons).
 *
 * A plain form post, like sign-in and sign-out, so it works from a tab left open across
 * a deploy. It lives under /api/auth, which middleware lets through without a session,
 * so the session is checked here: the account must exist and must have been given the
 * centre (lib/auth/centre-access.ts). Only then is a new cookie issued naming it.
 */
export async function POST(request: Request) {
  const origin = request.headers.get('origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return new NextResponse('Forbidden', { status: 403 });
  }

  const jar = await cookies();
  const claims = await readSessionToken(jar.get(SESSION_COOKIE)?.value, env.SESSION_SECRET);
  if (!claims) return NextResponse.redirect(new URL('/login', request.url), 303);

  const form = await request.formData().catch(() => null);
  const centreId = String(form?.get('centreId') ?? '');
  const from = form?.get('from');
  const target = pathAfterSwitch(typeof from === 'string' ? from : null);

  const next = /^[0-9a-f-]{36}$/i.test(centreId) ? await switchedClaims(claims.uid, centreId) : null;
  if (!next) return new NextResponse('You do not have access to that centre.', { status: 403 });

  // The new cookie expires when the old one would have: switching centre is not a way
  // to stay signed in longer.
  const maxAge = Math.max(0, claims.exp - Math.floor(Date.now() / 1000));
  jar.set(SESSION_COOKIE, await signToken({ ...next, exp: claims.exp }, env.SESSION_SECRET), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge,
  });

  // An assistant's pages are a short list; anything else would bounce to /floor anyway.
  const destination = next.role === 'assistant' && !/^\/(floor|emergency)/.test(target) ? '/floor' : target;
  return NextResponse.redirect(new URL(destination, request.url), 303);
}
