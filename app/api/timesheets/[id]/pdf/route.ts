import { and, eq } from 'drizzle-orm';
import { db } from '@/db';
import { timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { readPdf } from '@/lib/timesheets/pdf-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The original scan, so a reviewer can look at the handwriting behind a row. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { centre } = await requireInstructor();
  const { id } = await params;
  const [u] = await db
    .select({ pdf: timesheetUpload.pdf, fileName: timesheetUpload.fileName })
    .from(timesheetUpload)
    .where(and(eq(timesheetUpload.id, id), eq(timesheetUpload.centreId, centre.id)));
  if (!u) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(readPdf(u.pdf)), {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `inline; filename="${u.fileName.replace(/"/g, '')}"`,
      'cache-control': 'private, no-store',
    },
  });
}
