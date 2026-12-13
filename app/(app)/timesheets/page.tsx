import Link from 'next/link';
import { and, desc, eq, inArray, like, sql } from 'drizzle-orm';
import { db } from '@/db';
import { ksisStudent, timesheetRow, timesheetUnmatched, timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { centresFor, shortCentreName } from '@/lib/auth/centre-access';
import { formatLocalDate } from '@/lib/time/centre-time';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { UploadForm } from './upload-form';
import { KsisPanel } from './ksis-panel';

export const dynamic = 'force-dynamic';

/**
 * Time sheets: scan in, check, out to KSIS. Instructor only — an assistant has no
 * business reviewing scores, and the unmatched list holds children who are not
 * enrolled. The assistant allow-list in middleware.ts is positive, so this is locked
 * for them without a change there.
 */
export default async function TimesheetsPage() {
  const { centre, user } = await requireInstructor();
  const centres = await centresFor(user);

  const uploads = await db
    .select({
      id: timesheetUpload.id,
      fileName: timesheetUpload.fileName,
      classDate: timesheetUpload.classDate,
      status: timesheetUpload.status,
      error: timesheetUpload.error,
      pageCount: timesheetUpload.pageCount,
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

  // Pages of a scan headed with the other centre were filed there, as
  // "From <this centre> (<id>): <file>". Without this the scan looks empty here.
  const others = centres.filter((c) => c.id !== centre.id);
  const moved = others.length
    ? await db
        .select({ id: timesheetUpload.id, centreId: timesheetUpload.centreId, fileName: timesheetUpload.fileName })
        .from(timesheetUpload)
        .where(and(inArray(timesheetUpload.centreId, others.map((c) => c.id)), like(timesheetUpload.fileName, `From ${centre.name} (%`)))
    : [];
  const movedCounts = moved.length
    ? await db
        .select({ uploadId: timesheetRow.uploadId, status: timesheetRow.status, n: sql<number>`count(*)::int` })
        .from(timesheetRow)
        .where(inArray(timesheetRow.uploadId, moved.map((m) => m.id)))
        .groupBy(timesheetRow.uploadId, timesheetRow.status)
    : [];
  for (const c of movedCounts) byUpload.set(c.uploadId, { ...byUpload.get(c.uploadId), [c.status]: c.n });
  const movedFrom = (uploadId: string) =>
    moved
      .filter((m) => m.fileName.startsWith(`From ${centre.name} (${uploadId.slice(0, 8)}): `))
      .map((m) => ({ ...m, centre: others.find((c) => c.id === m.centreId)!, counts: byUpload.get(m.id) ?? {} }))
      .filter((m) => Object.keys(m.counts).length > 0);

  const [roster] = await db
    .select({ n: sql<number>`count(*)::int`, syncedAt: sql<string | null>`max(${ksisStudent.syncedAt})` })
    .from(ksisStudent)
    .where(eq(ksisStudent.centreId, centre.id));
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
          <Link href="/timesheets/history" className="underline underline-offset-4">
            KSIS history
          </Link>
        </div>
      </div>

      {!roster?.n && (
        <Card className="border-amber-300 bg-amber-50">
          <CardContent className="pt-6 text-sm">
            CenterLine has not read this centre&apos;s KSIS student list yet. Upload a scan (or press{' '}
            <strong>Enter into KSIS</strong> below) and sign in to KSIS in the window that opens — it reads the list
            first, then enters the grades.
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Upload</CardTitle>
        </CardHeader>
        <CardContent>
          <UploadForm />
          {centres.length > 1 && (
            <p className="mt-3 text-sm text-muted-foreground">
              Sheets from {centres.map((c) => shortCentreName(c.name)).join(' and ')} can go in one scan: each page goes to
              the centre written at its top. A page without a clear centre name stays at{' '}
              {shortCentreName(centre.name)} and waits for you.
            </p>
          )}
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
              </TableRow>
            </TableHeader>
            <TableBody>
              {uploads.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-muted-foreground">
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
                      <RowBadges c={c} />
                      {movedFrom(u.id).map((m) => (
                        <form key={m.id} method="post" action="/api/auth/switch-centre" className="mt-1 flex flex-wrap items-center gap-1 text-sm">
                          <input type="hidden" name="from" value="/timesheets" />
                          <span className="text-muted-foreground">Sent to {shortCentreName(m.centre.name)}:</span>
                          <RowBadges c={m.counts} />
                          <button type="submit" name="centreId" value={m.centre.id} className="font-medium underline underline-offset-4">
                            Open {shortCentreName(m.centre.name)}
                          </button>
                        </form>
                      ))}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <KsisPanel />

    </div>
  );
}

function RowBadges({ c }: { c: Record<string, number> }) {
  return (
    <>
      {c.entered ? <Badge variant="green">{c.entered} entered</Badge> : null}
      {c.ready ? <Badge variant="outline">{c.ready} ready</Badge> : null}
      {c.needs_review ? <Badge variant="amber">{c.needs_review} need you</Badge> : null}
      {c.unmatched ? <Badge variant="red">{c.unmatched} not in KSIS</Badge> : null}
      {c.ignored ? <Badge variant="secondary">{c.ignored} ignored</Badge> : null}
    </>
  );
}
