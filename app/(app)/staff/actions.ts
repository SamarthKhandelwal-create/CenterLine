'use server';

import { headers } from 'next/headers';
import { requireInstructor } from '@/lib/auth/current-user';
import { createResetLink } from '@/lib/auth/password-reset';

/**
 * A password-reset link for one person on this centre's staff, shown on screen for the
 * instructor to hand over or read out. Instructor only, and only for their own centre.
 *
 * This exists because the emailed reset needs an email provider, and the default sends
 * nothing: without this, a forgotten password has no way back in.
 */
export async function resetLinkFor(userId: string): Promise<{ url?: string; name?: string; error?: string }> {
  const { centre, user } = await requireInstructor();
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return { error: 'Pick somebody on the staff list.' };
  try {
    const origin = (await headers()).get('origin') ?? `https://${(await headers()).get('host')}`;
    const link = await createResetLink({ centreId: centre.id, userId, origin });
    console.log(`[password-reset] ${user.name} created a reset link for ${link.email}`);
    return { url: link.url, name: link.name };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
