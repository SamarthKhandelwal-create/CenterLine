import Link from 'next/link';
import { desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { timesheetUnmatched } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { loadNonStudents } from '@/lib/timesheets/service';
import { NonStudentsForm } from './non-students-form';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export const dynamic = 'force-dynamic';

/**
 * Names on the sheets that are not KSIS students — trial children, new enrolments,
 * or a name too garbled to match. Instructor only, kept out of everything sent to
 * KSIS. A row leaves this list on its own when it is matched (by a reviewer picking a
 * student, or by the next KSIS roster read finding them).
 */
export default async function UnmatchedPage() {
  const { centre } = await requireInstructor();
  const rows = await db
    .select()
    .from(timesheetUnmatched)
    .where(eq(timesheetUnmatched.centreId, centre.id))
    .orderBy(desc(timesheetUnmatched.classDate), desc(timesheetUnmatched.createdAt))
    .limit(500);
  const nonStudents = await loadNonStudents(centre.id);

  return (
    <div className="space-y-4">
      <div>
        <Link href="/timesheets" className="text-sm text-muted-foreground underline underline-offset-4">
          Time sheets
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Not in KSIS</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Students written on the sheets who could not be found in the KSIS roster. Nothing here is entered into KSIS.
          If one of these is a real student whose name was misread, open the scan and choose them on the row.
        </p>
        <a href="/api/timesheets/unresolved?kind=not-in-ksis" className="mt-2 inline-block text-sm font-medium underline underline-offset-4">
          Download this list (CSV)
        </a>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Students who are not in KSIS ({nonStudents.length})</CardTitle>
          <p className="text-sm text-muted-foreground">
            Students who come to the centre but are not in KSIS. Their rows go straight to this page and are never
            entered. Close misspellings count too.
          </p>
        </CardHeader>
        <CardContent>
          <NonStudentsForm initial={nonStudents} />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="pt-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Name as written</TableHead>
                <TableHead>Sub</TableHead>
                <TableHead>Level-sheet</TableHead>
                <TableHead>Time</TableHead>
                <TableHead>Marks</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    Everyone on the sheets so far is in KSIS.
                  </TableCell>
                </TableRow>
              )}
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{r.classDate}</TableCell>
                  <TableCell className="font-medium">{r.writtenName}</TableCell>
                  <TableCell>{r.subject}</TableCell>
                  <TableCell className="font-mono">{r.levelSheet}</TableCell>
                  <TableCell>{r.time}</TableCell>
                  <TableCell className="font-mono">{r.marks}</TableCell>
                  <TableCell>
                    <Link href={`/timesheets/${r.uploadId}`} className="text-sm underline underline-offset-4">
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
