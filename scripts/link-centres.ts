/**
 * Gives one instructor login access to more than one centre, so the owner signs in once
 * and switches centre from the header:
 *
 *   npx tsx scripts/link-centres.ts <email> "<centre name>" "<centre name>" [--apply]
 *   TARGET_DATABASE_URL=postgres://... npx tsx scripts/link-centres.ts <email> "<centre>" ... [--apply]
 *
 * Options:
 *   --apply                       write the change (without it, only prints what it would do)
 *   --login-centre "<centre>"     which of the address's accounts is the login, when it has
 *                                 an account at more than one centre
 *   --include-anderson            allow Kumon of Anderson, a separate business; refused otherwise
 *   --by "<name>"                 who is running this, kept on the record (default: link-centres)
 *
 * Centre names must be written in full, exactly as CenterLine spells them (case and spacing
 * aside); a name that does not match prints the list of real names. Safe to run again: a
 * centre the login already has is left as it is. Sets no password and changes no account —
 * it only adds rows to user_centre_access. Migration 0013 must be applied first.
 *
 * With TARGET_DATABASE_URL it writes to that Postgres (Neon) through postgres-js; without it,
 * to the local PGlite file, against a stopped server.
 */
import '../db/load-env';
import { assertExclusive } from '../db/pglite-lock';

function readArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--login-centre' || a === '--by') {
      flags[a.slice(2)] = argv[++i] ?? '';
    } else if (a.startsWith('--')) {
      flags[a.slice(2)] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = readArgs(process.argv.slice(2));
  const [email, ...centreNames] = positional;
  if (!email || centreNames.length === 0) {
    console.error(
      'Usage: [TARGET_DATABASE_URL=...] tsx scripts/link-centres.ts <email> "<centre name>" ["<centre name>" ...] ' +
        '[--login-centre "<centre name>"] [--include-anderson] [--by "<name>"] [--apply]',
    );
    process.exit(1);
  }
  const apply = flags.apply === true;

  const target = process.env.TARGET_DATABASE_URL;
  if (target) {
    process.env.DATABASE_URL = target;
    process.env.DATABASE_DRIVER = 'postgres';
  } else {
    const raw = process.env.DATABASE_URL ?? 'file:./.pgdata';
    if ((process.env.DATABASE_DRIVER ?? 'pglite') === 'pglite' && raw.startsWith('file:')) {
      assertExclusive(raw.replace(/^file:/, ''));
    }
  }
  console.log(`Target: ${target ? 'TARGET_DATABASE_URL' : 'local PGlite'}`);
  console.log(apply ? 'Mode: --apply (will write)' : 'Mode: dry run (nothing is written; add --apply to write)');

  // Imported after the driver is chosen: db/client reads it from the environment.
  const { createDb } = await import('../db/client');
  const { applyLink, describePlan, planLink } = await import('../lib/auth/link-centres');
  const db = createDb();

  const result = await planLink(db, {
    email,
    centreNames,
    loginCentre: typeof flags['login-centre'] === 'string' ? flags['login-centre'] : undefined,
    includeAnderson: flags['include-anderson'] === true,
  });
  if (!result.ok) {
    console.error(`\nNot linked: ${result.error}`);
    process.exit(1);
  }
  console.log(`\n${describePlan(result.plan)}`);

  if (!apply) {
    console.log('\nDry run: nothing written. Run again with --apply to make this change.');
    process.exit(0);
  }
  const by = typeof flags.by === 'string' && flags.by ? flags.by : 'link-centres';
  const added = await applyLink(db, result.plan, by);
  console.log(`\nDone: ${added} centre(s) added. The login sees a centre switcher under the header on its next page.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
