import 'server-only';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Where scans are kept. On this computer (PGlite) they are files in .timesheet-uploads/
 * (gitignored): PGlite runs out of memory holding a 30 MB scan as one text value. On the
 * hosted site (Postgres, where the disk does not last) they are base64 in the upload row.
 * The row stores "file:<name>" for a file; anything else is base64.
 */
const DIR = join(process.cwd(), '.timesheet-uploads');

export function pdfInDatabase(): boolean {
  return (process.env.DATABASE_DRIVER ?? 'pglite') === 'postgres';
}

export function savePdf(uploadId: string, bytes: Buffer): string {
  if (pdfInDatabase()) return bytes.toString('base64');
  mkdirSync(DIR, { recursive: true });
  const name = `${uploadId}.pdf`;
  writeFileSync(join(DIR, name), bytes, { mode: 0o600 });
  return `file:${name}`;
}

/** An empty scan to be filled part by part (see appendPdfFile and the upload route). */
export function startPdf(uploadId: string): string {
  return savePdf(uploadId, Buffer.alloc(0));
}

/** Adds a part to a file-backed scan. Database-backed scans are appended in SQL. */
export function appendPdfFile(stored: string, bytes: Buffer): void {
  appendFileSync(join(DIR, fileName(stored)), bytes);
}

function fileName(stored: string): string {
  const name = stored.slice(5);
  if (!/^[\w-]+\.pdf$/.test(name)) throw new Error('Bad scan reference');
  return name;
}

export function readPdf(stored: string): Buffer {
  if (stored.startsWith('file:')) return readFileSync(join(DIR, fileName(stored)));
  return Buffer.from(stored, 'base64');
}
