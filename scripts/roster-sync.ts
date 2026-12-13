/**
 * The monthly student-list pull (lib/import/sheet-sync.ts), by hand. Shows what it
 * would change; changes nothing unless --apply is given.
 *
 *   node --conditions=react-server node_modules/tsx/dist/cli.mjs scripts/roster-sync.ts
 *       [--centre "Kumon of Mason West"]   only this centre (default: every configured one)
 *       [--file path/to/list.xlsx]          use this copy instead of fetching from Drive
 *       [--apply]                           import it, and move that centre's next run a month on
 *       [--first-run 2026-12-13T19:50:00Z]  just set when the next automatic run is due
 *
 * Uses DATABASE_DRIVER / DATABASE_URL like the app (set them to reach production).
 */
import '../db/load-env';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { centre, rosterSync } from '../db/schema';
import { ROSTER_SOURCES, ensureSchedules, fetchSheet, runOne, syncCentre, type SyncResult } from '../lib/import/sheet-sync';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function print(r: SyncResult | { centre: string; error: string }) {
  if ('error' in r) return console.log(`\n${r.centre}: FAILED — ${r.error}`);
  console.log(`\n${r.centre}: ${r.applied ? 'APPLIED' : 'preview (nothing changed)'}`);
  console.log(`  ${r.counts.new} new, ${r.counts.updated} changed, ${r.counts.unchanged} unchanged, ${r.counts.ambiguous} left for a person`);
  if (r.skippedDiscontinued) console.log(`  ${r.skippedDiscontinued} discontinued (Class D) students CenterLine never had: not added`);
  if (r.commit) console.log(`  written: ${r.commit.created} created, ${r.commit.updated} updated, ${r.commit.skipped} skipped`);
  for (const c of r.changes) console.log(`  · ${c}`);
  for (const a of r.ambiguous) console.log(`  ? ${a} (could be more than one student: use the Import page)`);
  const n = r.notInKsis;
  if (n.added.length) console.log(`  Not in KSIS (U), added: ${n.added.join(', ')}`);
  if (n.removed.length) console.log(`  Not in KSIS, no longer U, taken off: ${n.removed.join(', ')}`);
  if (n.inKsisAnyway.length) console.log(`  Marked U but KSIS has them, so not listed: ${n.inKsisAnyway.join(', ')}`);
}

async function main() {
  const only = opt('--centre');
  const file = opt('--file');
  const apply = args.includes('--apply');
  const firstRun = opt('--first-run');
  const centres = await db.select().from(centre);
  const sources = ROSTER_SOURCES.filter((s) => !only || s.centreName === only);
  if (!sources.length) throw new Error(`No roster source for "${only}". Configured: ${ROSTER_SOURCES.map((s) => s.centreName).join(', ')}`);
  if (file && sources.length !== 1) throw new Error('--file needs --centre');

  if (firstRun) {
    const at = new Date(firstRun);
    if (Number.isNaN(at.getTime())) throw new Error('--first-run needs a date and time');
    await ensureSchedules(at);
    for (const s of sources) {
      const c = centres.find((x) => x.name === s.centreName);
      if (c) await db.update(rosterSync).set({ nextRunAt: at }).where(eq(rosterSync.centreId, c.id));
      console.log(`${s.centreName}: next automatic run ${at.toISOString()}`);
    }
    return;
  }
  for (const s of sources) {
    const c = centres.find((x) => x.name === s.centreName);
    if (!c) {
      console.log(`\n${s.centreName}: no such centre in this database`);
      continue;
    }
    const bytes = file ? readFileSync(file) : undefined;
    if (apply) {
      await ensureSchedules();
      print(await runOne(c.id, { file: bytes }));
    } else {
      print(await syncCentre(c.id, bytes ?? (await fetchSheet(s.fileId)), false).catch((e) => ({ centre: s.centreName, error: (e as Error).message })));
    }
  }
}

main()
  .catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
