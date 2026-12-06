import 'server-only';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Scans are kept as files on this computer (gitignored), not in the database: a
 * scanner's PDF can be 30 MB or more, and PGlite runs out of memory holding one as a
 * single text value. The upload row stores "file:<name>"; older uploads still hold
 * their base64 inline, which readPdf also understands.
 */
const DIR = join(process.cwd(), '.timesheet-uploads');

export function savePdf(uploadId: string, bytes: Buffer): string {
  mkdirSync(DIR, { recursive: true });
  const name = `${uploadId}.pdf`;
  writeFileSync(join(DIR, name), bytes, { mode: 0o600 });
  return `file:${name}`;
}

export function readPdf(stored: string): Buffer {
  if (stored.startsWith('file:')) {
    const name = stored.slice(5);
    if (!/^[\w-]+\.pdf$/.test(name)) throw new Error('Bad scan reference');
    return readFileSync(join(DIR, name));
  }
  return Buffer.from(stored, 'base64');
}
