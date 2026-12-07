import Link from 'next/link';
import { desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { ksisChange, timesheetRow } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { UndoButton } from './undo-button';

export const dynamic = 'force-dynamic';

const STATUS: Record<string, string> = {
  applied: 'In KSIS',
  undo_requested: 'Undo waiting for the next KSIS session',
  undone: 'Undone',
  undo_failed: 'Undo failed — see note',
};

/**
 * Every change CenterLine has made in KSIS, newest first, with Undo. Each entry keeps
 * the boxes as they were before, so Undo puts them back exactly (the bot checks the
 * boxes still show what it typed before changing anything).
 */
export default async function KsisHistoryPage() {
  const { centre } = await requireInstructor();
  const changes = await db
    .select({ c: ksisChange, uploadId: timesheetRow.uploadId })
    .from(ksisChange)
    .innerJoin(timesheetRow, eq(timesheetRow.id, ksisChange.rowId))
    .where(eq(ksisChange.centreId, centre.id))
    .orderBy(desc(ksisChange.createdAt))
    .limit(500);

  return (
    <div className="space-y-4">
      <div>
        <Link href="/timesheets" className="text-sm text-muted-foreground underline underline-offset-4">
          Time sheets
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">KSIS history</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Every grade CenterLine has entered in KSIS. <strong>Undo</strong> puts that day&apos;s boxes back the way they
          were; it happens in the next KSIS session, which starts by itself. Each row&apos;s full history, with Revert, is
          on its scan&apos;s page.
        </p>
      </div>
      <Card>
        <CardContent className="pt-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Entered</TableHead>
                <TableHead>Student</TableHead>
                <TableHead>Sub</TableHead>
                <TableHead>Card day</TableHead>
                <TableHead>Grades</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {changes.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    Nothing has been entered in KSIS yet.
                  </TableCell>
                </TableRow>
              )}
              {changes.map(({ c, uploadId }) => (
                <TableRow key={c.id}>
                  <TableCell className="whitespace-nowrap">
                    {c.createdAt.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: centre.timezone })}
                  </TableCell>
                  <TableCell className="font-medium">{c.studentName}</TableCell>
                  <TableCell>{c.subject}</TableCell>
                  <TableCell>{c.cardDate}</TableCell>
                  <TableCell className="font-mono text-xs">{(c.cells as { after: string }[]).map((x) => x.after).join(' ')}</TableCell>
                  <TableCell className="text-sm">
                    {STATUS[c.status] ?? c.status}
                    {c.note && <div className="text-xs text-muted-foreground">{c.note}</div>}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    <UndoButton uploadId={uploadId} rowId={c.rowId} status={c.status} />{' '}
                    <Link href={`/timesheets/${uploadId}`} className="text-sm underline underline-offset-4">
                      Scan
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
