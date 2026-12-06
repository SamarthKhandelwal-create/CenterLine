import { nameSimilarity } from './match';

type Readable = { line: number; name: string; levelSheet: string };

/**
 * Pairs each row of the first reading with the same row of the second. Line numbers
 * usually agree, but a reader can skip a struck-out line, so a neighbour within two
 * lines is accepted when the name or level-sheet confirms it. Each second-reading row
 * is used once. Returns, for each first-reading row, its partner or null.
 */
export function alignReadings<T extends Readable>(first: T[], second: T[]): (T | null)[] {
  const used = new Set<number>();
  return first.map((a) => {
    let best = -1;
    let bestScore = 1.2;
    second.forEach((b, i) => {
      if (used.has(i)) return;
      const d = Math.abs(b.line - a.line);
      if (d > 2) return;
      const score =
        (d === 0 ? 1 : 0.4) +
        (a.name.trim() && b.name.trim() ? nameSimilarity(a.name, b.name) : 0.3) +
        (squash(a.levelSheet) && squash(a.levelSheet) === squash(b.levelSheet) ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    });
    if (best < 0) return null;
    used.add(best);
    return second[best]!;
  });
}

function squash(s: string): string {
  return s.toUpperCase().replace(/[\s.]/g, '');
}
