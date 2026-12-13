import { eq, sql } from 'drizzle-orm';
import type { Db } from '@/db/client';
import { centre as centreT, user as userT, userCentreAccess } from '@/db/schema';

/**
 * Gives one sign-in access to more than one centre (scripts/link-centres.ts).
 *
 * Kept apart from the script so it can be tested against a real database. Nothing here
 * guesses: every centre must be named in full, exactly as it is spelled in CenterLine,
 * because two of the centres differ only by " - North" and a near-miss would hand the
 * owner's login the wrong one.
 */

export type LinkRequest = {
  email: string;
  centreNames: string[];
  /** Which of the address's accounts is the login, when it has one at more than one centre. */
  loginCentre?: string;
  /** Anderson is a separate business; it is never linked unless this is also given. */
  includeAnderson?: boolean;
};

export type LinkPlan = {
  login: { id: string; email: string; name: string; centreId: string; centreName: string };
  /** Centres to be added. */
  grant: { id: string; name: string }[];
  /** Centres the login already has (its own centre, or linked before). */
  already: { id: string; name: string }[];
  /** Things a person should know before applying, e.g. a second account at a linked centre. */
  notes: string[];
};

export type LinkResult = { ok: true; plan: LinkPlan } | { ok: false; error: string };

/** Spelling-insensitive only in the ways that are never meaningful: case, spaces, dash style. */
function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/[\u2010-\u2015]/g, '-').replace(/\s+/g, ' ');
  return norm(a) === norm(b);
}

const isAnderson = (name: string) => /anderson/i.test(name);

export async function planLink(db: Db, req: LinkRequest): Promise<LinkResult> {
  const email = req.email.trim().toLowerCase();
  if (!email.includes('@')) return { ok: false, error: `"${req.email}" is not an email address.` };
  if (req.centreNames.length === 0) return { ok: false, error: 'Name at least one centre.' };

  const allCentres = await db.select({ id: centreT.id, name: centreT.name }).from(centreT);
  const listing = allCentres.map((c) => `  "${c.name}"`).sort().join('\n');

  const named: { id: string; name: string }[] = [];
  for (const wanted of req.centreNames) {
    const hits = allCentres.filter((c) => sameName(c.name, wanted));
    if (hits.length !== 1) {
      return {
        ok: false,
        error: hits.length
          ? `More than one centre is called "${wanted}".`
          : `No centre is called "${wanted}". Use the full name, exactly as one of these:\n${listing}`,
      };
    }
    const c = hits[0]!;
    if (isAnderson(c.name) && !req.includeAnderson) {
      return {
        ok: false,
        error: `"${c.name}" is a separate business and is not linked to other centres. If that really is intended, add --include-anderson.`,
      };
    }
    if (!named.some((n) => n.id === c.id)) named.push(c);
  }

  const accounts = await db
    .select({ user: userT, centreName: centreT.name })
    .from(userT)
    .innerJoin(centreT, eq(centreT.id, userT.centreId))
    .where(sql`lower(${userT.email}) = ${email}`);
  if (accounts.length === 0) return { ok: false, error: `No account uses ${email}.` };

  let login: (typeof accounts)[number] | undefined;
  if (req.loginCentre) {
    login = accounts.find((a) => sameName(a.centreName, req.loginCentre!));
    if (!login) return { ok: false, error: `${email} has no account at "${req.loginCentre}".` };
  } else if (accounts.length === 1) {
    login = accounts[0];
  } else {
    const atNamed = accounts.filter((a) => named.some((n) => n.id === a.user.centreId));
    if (atNamed.length !== 1) {
      return {
        ok: false,
        error: `${email} has an account at ${accounts.map((a) => `"${a.centreName}"`).join(' and ')}. Say which one is the login with --login-centre "<centre name>".`,
      };
    }
    login = atNamed[0];
  }
  if (!login) return { ok: false, error: 'Could not choose the login.' };
  if (login.user.role !== 'instructor') {
    return { ok: false, error: `${email} at "${login.centreName}" is an assistant account. Only an instructor login is linked to other centres.` };
  }
  if (isAnderson(login.centreName) && !req.includeAnderson) {
    return { ok: false, error: `The login belongs to "${login.centreName}", a separate business. Add --include-anderson only if that is intended.` };
  }

  const existing = await db
    .select({ centreId: userCentreAccess.centreId })
    .from(userCentreAccess)
    .where(eq(userCentreAccess.userId, login.user.id));
  const has = new Set([login.user.centreId, ...existing.map((e) => e.centreId)]);

  const notes: string[] = [];
  for (const n of named) {
    const other = accounts.find((a) => a.user.centreId === n.id && a.user.id !== login!.user.id);
    if (other) {
      notes.push(
        `${email} also has its own account at "${n.name}". It keeps working with its own password; this login reaches "${n.name}" with its password too.`,
      );
    }
  }

  return {
    ok: true,
    plan: {
      login: { id: login.user.id, email: login.user.email, name: login.user.name, centreId: login.user.centreId, centreName: login.centreName },
      grant: named.filter((n) => !has.has(n.id)),
      already: named.filter((n) => has.has(n.id)),
      notes,
    },
  };
}

/** Writes the plan. Running it twice changes nothing the second time. Returns how many centres were added. */
export async function applyLink(db: Db, plan: LinkPlan, grantedBy: string): Promise<number> {
  if (plan.grant.length === 0) return 0;
  const added = await db
    .insert(userCentreAccess)
    .values(plan.grant.map((c) => ({ userId: plan.login.id, centreId: c.id, grantedBy })))
    .onConflictDoNothing()
    .returning({ centreId: userCentreAccess.centreId });
  return added.length;
}

export function describePlan(plan: LinkPlan): string {
  const lines = [
    `Login: ${plan.login.email} (${plan.login.name}), whose own centre is "${plan.login.centreName}".`,
    ...plan.already.map((c) => `  already has  "${c.name}"`),
    ...plan.grant.map((c) => `  will add     "${c.name}"`),
  ];
  if (plan.grant.length === 0) lines.push('Nothing to add: the login already has every centre named.');
  for (const n of plan.notes) lines.push(`Note: ${n}`);
  return lines.join('\n');
}
