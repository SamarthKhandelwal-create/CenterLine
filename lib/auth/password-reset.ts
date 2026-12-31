import 'server-only';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db as defaultDb, type Db } from '@/db';
import { centre as centreT, passwordResetToken, user as userT } from '@/db/schema';
import { env } from '@/lib/env';
import { canUseCentre } from '@/lib/auth/centre-access';
import { getEmailProvider } from '@/lib/email/provider';
import { RESET_EXPIRY_MINUTES, passwordResetEmail } from '@/lib/email/templates';
import { canSignIn, hashPassword } from './password';

export const MIN_PASSWORD_LENGTH = 10;
const TOKEN_TTL_MS = RESET_EXPIRY_MINUTES * 60_000;

/**
 * 32 bytes from the CSPRNG. Long enough that guessing is not a threat model, short
 * enough to survive a mail client wrapping the line.
 */
function generateResetToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Only the HMAC reaches the database, keyed by the same secret that protects student
 * cards. A read of `password_reset_token` therefore yields nothing an attacker can put
 * in a URL — the same reason `credential` stores a hash rather than the token.
 *
 * HMAC rather than scrypt because the input is already 256 bits of entropy: there is
 * no dictionary to slow down, and a reset link click should not cost a KDF.
 */
export function hashResetToken(token: string): string {
  return createHmac('sha256', env.CREDENTIAL_HMAC_SECRET).update(token).digest('base64url');
}

export type ResetRequestOutcome =
  | { status: 'sent' }
  | { status: 'no_account' }
  | { status: 'send_failed'; error: string };

/**
 * Issues a reset and emails it.
 *
 * The caller must not vary its response on the outcome — see the route. This function
 * reports honestly so the server log and the tests can see what happened; the HTTP
 * layer is what flattens it.
 *
 * Any outstanding token for the user is retired first. Asking twice because the first
 * email was slow should not leave two live links, and the newest request is the one
 * the person is looking at.
 */
export async function requestPasswordReset(
  args: { email: string; origin: string; at?: Date },
  db: Db = defaultDb,
): Promise<ResetRequestOutcome> {
  const at = args.at ?? new Date();
  const email = args.email.trim().toLowerCase();
  if (!email) return { status: 'no_account' };

  // An address can hold an account at more than one centre. Every one of them gets its
  // own link, each naming its centre in the email, because there is nothing here that
  // could pick between them — and picking silently would reset the wrong password.
  const rows = await db
    .select({
      id: userT.id,
      email: userT.email,
      name: userT.name,
      passwordHash: userT.passwordHash,
      centreName: centreT.name,
    })
    .from(userT)
    .innerJoin(centreT, eq(centreT.id, userT.centreId))
    .where(sql`lower(${userT.email}) = ${email}`);

  // An account with no password is a name on the kiosk, not a way in. Issuing a reset
  // link would quietly turn it into a sign-in account, which is the opposite of what
  // removing the password meant — so it is treated exactly like an unknown address.
  // Giving one a password back is an instructor's decision, made deliberately.
  const targets = rows.filter((r) => canSignIn(r.passwordHash));
  if (targets.length === 0) return { status: 'no_account' };

  let lastFailure: string | null = null;
  for (const target of targets) {
    const outcome = await issueResetFor(target, { origin: args.origin, at }, db);
    if (outcome.status === 'send_failed') lastFailure = outcome.error;
  }

  return lastFailure ? { status: 'send_failed', error: lastFailure } : { status: 'sent' };
}

/**
 * A fresh single-use token for one account, with any outstanding one retired. Shared by
 * the emailed reset and the link an instructor hands over in person.
 */
async function issueResetToken(userId: string, at: Date, db: Db): Promise<string> {
  const token = generateResetToken();
  await db.transaction(async (tx) => {
    await tx
      .update(passwordResetToken)
      .set({ usedAt: at })
      .where(and(eq(passwordResetToken.userId, userId), isNull(passwordResetToken.usedAt)));

    await tx.insert(passwordResetToken).values({
      userId,
      tokenHash: hashResetToken(token),
      expiresAt: new Date(at.getTime() + TOKEN_TTL_MS),
      createdAt: at,
    });
  });
  return token;
}

function resetUrlFor(token: string, origin: string): string {
  const base = (env.APP_URL || origin).replace(/\/$/, '');
  return `${base}/reset-password?token=${encodeURIComponent(token)}`;
}

/**
 * A reset link for one account at the instructor's own centre, to read out or hand over
 * — no email anywhere. This is the path that works when no email provider is set up,
 * which is the default, and the only one that works for an address the centre's provider
 * cannot deliver to.
 *
 * The caller must already have checked that the person asking is this centre's
 * instructor; the centre is re-checked here so a stale id cannot reach another centre.
 */
export async function createResetLink(
  args: { centreId: string; userId: string; origin: string; at?: Date },
  db: Db = defaultDb,
): Promise<{ url: string; name: string; email: string; expiresInMinutes: number }> {
  const at = args.at ?? new Date();
  const [person] = await db
    .select({ id: userT.id, name: userT.name, email: userT.email, centreId: userT.centreId })
    .from(userT)
    .where(eq(userT.id, args.userId));
  // Their own centre, or one they have been given — the same check every other page makes.
  if (!person || !(await canUseCentre(person, args.centreId, db))) {
    throw new Error('That person is not on this centre’s staff.');
  }

  const token = await issueResetToken(person.id, at, db);
  return {
    url: resetUrlFor(token, args.origin),
    name: person.name,
    email: person.email,
    expiresInMinutes: RESET_EXPIRY_MINUTES,
  };
}

/** Issues and emails one link, for one account. */
async function issueResetFor(
  found: { id: string; email: string; name: string; centreName: string },
  args: { origin: string; at: Date },
  db: Db,
): Promise<ResetRequestOutcome> {
  const at = args.at;
  const token = await issueResetToken(found.id, at, db);
  const resetUrl = resetUrlFor(token, args.origin);

  const result = await getEmailProvider().send(
    passwordResetEmail({
      to: found.email,
      name: found.name,
      centreName: found.centreName,
      resetUrl,
    }),
  );

  if (result.status === 'failed') {
    // The token stays live, and the link itself goes to the log: a provider outage must
    // not be the end of the road, and reading it out of the log is the documented way
    // back in when email is broken or was never set up. A retry issues a fresh one.
    console.error(`[password-reset] send failed for ${found.email}: ${result.error}\n[password-reset] link for ${found.email}: ${resetUrl}`);
    return { status: 'send_failed', error: result.error };
  }

  return { status: 'sent' };
}

export type ResetTokenCheck =
  | { valid: true; userId: string; tokenId: string }
  | { valid: false; reason: 'unknown' | 'used' | 'expired' };

/**
 * Looks a token up without spending it. Used by the reset page so a dead link is a
 * sentence on screen rather than a form that fails after the person has typed a
 * password into it twice.
 */
export async function checkResetToken(
  token: string,
  at: Date = new Date(),
  db: Db = defaultDb,
): Promise<ResetTokenCheck> {
  if (!token) return { valid: false, reason: 'unknown' };

  const hash = hashResetToken(token);
  const rows = await db
    .select()
    .from(passwordResetToken)
    .where(eq(passwordResetToken.tokenHash, hash))
    .limit(1);

  const row = rows[0];
  if (!row) return { valid: false, reason: 'unknown' };

  // Constant-time even though the lookup above was an indexed equality — the compare
  // costs nothing and keeps the shape right if this ever becomes a scan.
  const a = Buffer.from(row.tokenHash);
  const b = Buffer.from(hash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { valid: false, reason: 'unknown' };

  if (row.usedAt !== null) return { valid: false, reason: 'used' };
  if (row.expiresAt.getTime() <= at.getTime()) return { valid: false, reason: 'expired' };

  return { valid: true, userId: row.userId, tokenId: row.id };
}

export type ResetOutcome =
  | { status: 'ok'; userId: string }
  | { status: 'invalid'; reason: 'unknown' | 'used' | 'expired' }
  | { status: 'weak_password' };

/**
 * Spends the token and sets the new password, in one transaction.
 *
 * The UPDATE that marks the token used carries `used_at IS NULL` in its WHERE clause
 * and the outcome is decided by how many rows came back. Two tabs submitting the same
 * link at once is not a race this can afford to lose — that is a second password
 * change nobody asked for — and checking-then-writing would lose it.
 */
export async function resetPasswordWithToken(
  args: { token: string; newPassword: string; at?: Date },
  db: Db = defaultDb,
): Promise<ResetOutcome> {
  const at = args.at ?? new Date();

  if (args.newPassword.normalize('NFKC').length < MIN_PASSWORD_LENGTH) {
    return { status: 'weak_password' };
  }

  const check = await checkResetToken(args.token, at, db);
  if (!check.valid) return { status: 'invalid', reason: check.reason };

  const passwordHash = await hashPassword(args.newPassword);

  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(passwordResetToken)
      .set({ usedAt: at })
      .where(and(eq(passwordResetToken.id, check.tokenId), isNull(passwordResetToken.usedAt)))
      .returning({ userId: passwordResetToken.userId });

    const row = claimed[0];
    if (!row) return { status: 'invalid', reason: 'used' } as const;

    await tx.update(userT).set({ passwordHash }).where(eq(userT.id, row.userId));

    // Any other link outstanding for this person dies with the password it was issued
    // against — including one an attacker requested moments before.
    await tx
      .update(passwordResetToken)
      .set({ usedAt: at })
      .where(and(eq(passwordResetToken.userId, row.userId), isNull(passwordResetToken.usedAt)));

    return { status: 'ok', userId: row.userId } as const;
  });
}

/** Housekeeping for spent and expired rows. Nothing depends on it running. */
export async function pruneResetTokens(
  olderThan: Date = new Date(Date.now() - 30 * 24 * 60 * 60_000),
  db: Db = defaultDb,
): Promise<number> {
  const rows = await db
    .delete(passwordResetToken)
    .where(sql`${passwordResetToken.createdAt} < ${olderThan.toISOString()}`)
    .returning({ id: passwordResetToken.id });
  return rows.length;
}
