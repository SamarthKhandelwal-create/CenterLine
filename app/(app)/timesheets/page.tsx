import Link from 'next/link';
import { desc, eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { ksisAlias, ksisStudent, timesheetRow, timesheetUnmatched, timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { formatLocalDate } from '@/lib/time/centre-time';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { UploadForm } from './upload-form';
import { KsisPanel } from './ksis-panel';
import { ForgetButton } from './forget-button';

export const dynamic = 'force-dynamic';

/**
 * Time sheets: scan in, check, out to KSIS. Instructor only — an assistant has no
 * business reviewing scores, and the unmatched list holds children who are not
 * enrolled. The assistant allow-list in middleware.ts is positive, so this is locked
 * for them without a change there.
 */
export default async function TimesheetsPage() {
  const { centre } = await requireInstructor();

  const uploads = await db
    .select({
      id: timesheetUpload.id,
      fileName: timesheetUpload.fileName,
      classDate: timesheetUpload.classDate,
      status: timesheetUpload.status,
      error: timesheetUpload.error,
      pageCount: timesheetUpload.pageCount,
      inputTokens: timesheetUpload.inputTokens,
      outputTokens: timesheetUpload.outputTokens,
      model: timesheetUpload.model,
      createdAt: timesheetUpload.createdAt,
    })
    .from(timesheetUpload)
    .where(eq(timesheetUpload.centreId, centre.id))
    .orderBy(desc(timesheetUpload.createdAt))
    .limit(30);

  const counts = await db
    .select({ uploadId: timesheetRow.uploadId, status: timesheetRow.status, n: sql<number>`count(*)::int` })
    .from(timesheetRow)
    .where(eq(timesheetRow.centreId, centre.id))
    .groupBy(timesheetRow.uploadId, timesheetRow.status);
  const byUpload = new Map<string, Record<string, number>>();
  for (const c of counts) byUpload.set(c.uploadId, { ...byUpload.get(c.uploadId), [c.status]: c.n });

  const [roster] = await db
    .select({ n: sql<number>`count(*)::int`, syncedAt: sql<string | null>`max(${ksisStudent.syncedAt})` })
    .from(ksisStudent)
    .where(eq(ksisStudent.centreId, centre.id));
  const aliases = await db.select().from(ksisAlias).where(eq(ksisAlias.centreId, centre.id)).orderBy(ksisAlias.written);
  const [unmatched] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(timesheetUnmatched)
    .where(eq(timesheetUnmatched.centreId, centre.id));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Time sheets</h1>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Upload a scan of the day&apos;s sheets. Every row is read, matched to a KSIS student and checked. Rows
            CenterLine is sure about go into KSIS; anything doubtful waits for you, and goes in once you have fixed it.
          </p>
        </div>
        <div className="flex gap-4 text-sm font-medium">
          <Link href="/timesheets/help" className="underline underline-offset-4">
            User manual
          </Link>
          <Link href="/timesheets/unmatched" className="underline underline-offset-4">
            Not in KSIS ({unmatched?.n ?? 0})
          </Link>
        </div>
      </div>

      {!roster?.n && (
        <Card className="border-amber-300 bg-amber-50">
          <CardContent className="pt-6 text-sm">
            CenterLine has not read your KSIS student list yet, so it cannot match names. Press{' '}
            <strong>Check against KSIS</strong> below once and sign in — it reads the list and changes nothing.
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Upload</CardTitle>
        </CardHeader>
        <CardContent>
          <UploadForm />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Scans</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Class date</TableHead>
                <TableHead>File</TableHead>
                <TableHead>Rows</TableHead>
                <TableHead>Reading cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {uploads.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground">
                    Nothing uploaded yet.
                  </TableCell>
                </TableRow>
              )}
              {uploads.map((u) => {
                const c = byUpload.get(u.id) ?? {};
                return (
                  <TableRow key={u.id}>
                    <TableCell className="font-medium">
                      <Link href={`/timesheets/${u.id}`} className="underline underline-offset-4">
                        {u.classDate}
                      </Link>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {u.fileName} · {u.pageCount} pages · {formatLocalDate(u.createdAt, centre.timezone)}
                      {u.error && <div className="text-red-700">{u.error}</div>}
                    </TableCell>
                    <TableCell className="space-x-1">
                      {u.status === 'reading' && <Badge variant="secondary">Reading…</Badge>}
                      {c.entered ? <Badge variant="green">{c.entered} entered</Badge> : null}
                      {c.ready ? <Badge variant="outline">{c.ready} ready</Badge> : null}
                      {c.needs_review ? <Badge variant="amber">{c.needs_review} need you</Badge> : null}
                      {c.unmatched ? <Badge variant="red">{c.unmatched} not in KSIS</Badge> : null}
                      {c.ignored ? <Badge variant="secondary">{c.ignored} ignored</Badge> : null}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {costLabel(u.model, u.inputTokens, u.outputTokens)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <KsisPanel />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Remembered spellings ({aliases.length})</CardTitle>
          <p className="text-sm text-muted-foreground">
            When you pick the right student for a misspelled name, CenterLine remembers it and matches that spelling
            by itself next time. Remove one if it was a mistake.
          </p>
        </CardHeader>
        <CardContent>
          {aliases.length === 0 ? (
            <p className="text-sm text-muted-foreground">None yet.</p>
          ) : (
            <ul className="divide-y text-sm">
              {aliases.map((a) => (
                <li key={a.written} className="flex items-center justify-between gap-3 py-1.5">
                  <span>
                    <span className="font-mono">{a.written}</span> → {a.studentName}{' '}
                    <span className="text-xs text-muted-foreground">({a.createdBy})</span>
                  </span>
                  <ForgetButton written={a.written} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** Indicative only, from published per-token prices. */
function costLabel(model: string, input: number, output: number): string {
  const price: Record<string, [number, number]> = {
    'claude-opus-5-5': [4, 20],
    'claude-sonnet-5-5': [2, 10],
    'claude-haiku-5-5': [0.1, 0.5],
  };
  if (!input && !output) return '—';
  // "primary + check" when two readings were made; the cost shown is the primary's rate on all tokens.
  const p = price[model.split(' + ')[0] ?? model];
  if (!p) return `${input + output} tokens`;
  const usd = (input * p[0] + output * p[1]) / 1_000_000;
  return `$${usd.toFixed(usd < 0.1 ? 3 : 2)} · ${model.replace('claude-', '')}`;
}
