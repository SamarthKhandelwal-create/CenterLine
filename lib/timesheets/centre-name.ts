import { levenshtein } from './match';

/**
 * Which centre a time sheet page is for, from the centre name at the top of the page.
 *
 * An owner with two centres scans both centres' sheets in one go. Each sheet has the
 * centre written or printed at the top, in whatever form came to hand: "Mason",
 * "Mason West", "North", "Liberty Twp North", "LTN". This picks one of *her* centres
 * from that — never a centre she does not have — or says it cannot tell, and then the
 * page stays with the centre the scan was uploaded from and its rows wait for her.
 *
 * It answers only when one centre is clearly meant: the written words must mostly be
 * words of that centre's name, and no other centre may fit as well. "Liberty" alone
 * picks North when her other centre is Mason West, because nothing else fits.
 */

export type CentreOption = { id: string; name: string };

/** Words that say nothing about which centre: the brand, the form's own title, the state. */
const FILLER = new Set([
  'kumon', 'of', 'the', 'at', 'and', 'center', 'centre', 'learning', 'math', 'reading',
  'time', 'sheet', 'sheets', 'timesheet', 'class', 'record', 'name', 'oh', 'ohio',
]);

/** Short forms written on sheets. */
const SHORT: Record<string, string> = {
  twp: 'township', twsp: 'township', tship: 'township', township: 'township',
  n: 'north', no: 'north', nth: 'north',
  s: 'south', e: 'east', w: 'west',
  lib: 'liberty', mt: 'mount', st: 'saint',
};

export function centreWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((w) => SHORT[w] ?? w)
    .filter((w) => !FILLER.has(w));
}

/** One written word against one word of a centre's name, allowing for a slip of the pen. */
function sameWord(written: string, own: string): boolean {
  if (written === own) return true;
  // "Mas" for Mason, "Liber" for Liberty.
  if (written.length >= 3 && own.startsWith(written)) return true;
  if (written.length >= 4) return levenshtein(written, own) <= (own.length >= 7 ? 2 : 1);
  return false;
}

type Fit = { centre: CentreOption; covered: number; missing: number };

function fit(said: string[], centre: CentreOption): Fit {
  const own = centreWords(centre.name);
  const initials = own.map((w) => w[0]).join('');
  const used = new Set<number>();
  let covered = 0;
  for (const w of said) {
    // Initials: "LTN" for Liberty Township North, "MW" for Mason West, "LT" (as in
    // "LT North") for Liberty Township.
    if (own.length >= 2 && w.length >= 2 && !own.includes(w) && initials.startsWith(w)) {
      for (let k = 0; k < w.length; k++) used.add(k);
      covered++;
      continue;
    }
    const k = own.findIndex((o, idx) => !used.has(idx) && sameWord(w, o));
    if (k >= 0) {
      used.add(k);
      covered++;
    }
  }
  return { centre, covered, missing: own.length - used.size };
}

export function matchCentreName(written: string, centres: CentreOption[]): CentreOption | null {
  const said = centreWords(written);
  if (said.length === 0 || centres.length === 0) return null;
  const fits = centres
    .map((c) => fit(said, c))
    .filter((f) => f.covered > 0)
    .sort((a, b) => b.covered - a.covered || a.missing - b.missing);
  const best = fits[0];
  if (!best) return null;
  // Most of what is written must belong to this centre: "West Chester" is not Mason West.
  if (best.covered * 2 <= said.length) return null;
  // Another centre fitting the written words just as well settles it only when this
  // one is named in full: "Liberty Township" is Kumon of Liberty Township, not North,
  // but "Liberty" alone could be either.
  const runnerUp = fits[1];
  if (runnerUp && runnerUp.covered === best.covered && (best.missing > 0 || runnerUp.missing === 0)) return null;
  return best.centre;
}

/** The start of the note on rows from a page whose centre could not be told. */
const UNSURE = 'Centre not clear: ';

export function centreUnsureNote(written: string, keptAt: string): string {
  const top = written.trim()
    ? `the top of the page says "${written.trim()}"`
    : 'no centre name was found at the top of the page';
  return (
    `${UNSURE}${top}, so it was kept at ${keptAt}. If this is ${keptAt}'s sheet, use Fix to confirm the student. ` +
    `If it is another centre's, press Ignore and upload the page again with the centre's name written clearly at the top.`
  );
}

export function isCentreUnsureNote(issue: string): boolean {
  return issue.startsWith(UNSURE);
}

/**
 * Where one page goes. `written` is the centre name as each reading of the page saw it
 * (the first reading, then the cross-check). Someone with one centre is never asked:
 * every page is that centre's, exactly as before.
 */
export function placePage(
  written: (string | null | undefined)[],
  uploadCentre: CentreOption,
  centres: CentreOption[],
): { centre: CentreOption; unsure: boolean; written: string } {
  const seen = written.map((w) => (w ?? '').trim());
  const first = seen.find(Boolean) ?? '';
  if (centres.length <= 1) return { centre: uploadCentre, unsure: false, written: first };
  const hits = seen.map((w) => ({ w, hit: w ? matchCentreName(w, centres) : null })).filter((h) => h.hit);
  // The two readings naming different centres is as good as not knowing.
  const distinct = new Set(hits.map((h) => h.hit!.id));
  if (distinct.size === 1) return { centre: hits[0]!.hit!, unsure: false, written: hits[0]!.w };
  return { centre: uploadCentre, unsure: true, written: first };
}
