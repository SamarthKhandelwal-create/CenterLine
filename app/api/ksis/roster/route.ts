import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import { centre, ksisStudent } from '@/db/schema';
import { isAuthorizedBot } from '@/lib/ksis/bot-auth';
import { recheckWaiting } from '@/lib/timesheets/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({
  centreId: z.uuid(),
  students: z
    .array(
      z.object({
        studentGuid: z.string().min(1),
        studentId: z.string(),
        name: z.string().min(1),
        subjects: z.array(
          z.object({
            subject: z.enum(['M', 'R']),
            classId: z.string().min(1),
            level: z.string(),
            currentNo: z.number().nullable(),
          }),
        ),
      }),
    )
    .min(1),
});

/**
 * Replaces the centre's KSIS roster with what the bot just read from Report B, then
 * re-checks every row still waiting on a match — a student enrolled since the scan was
 * read stops being "unmatched" without anyone re-uploading.
 */
export async function POST(request: Request) {
  if (!isAuthorizedBot(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  const { centreId, students } = parsed.data;

  const [c] = await db.select({ id: centre.id }).from(centre).where(eq(centre.id, centreId));
  if (!c) return NextResponse.json({ error: 'unknown centre' }, { status: 404 });

  await db.transaction(async (tx) => {
    await tx.delete(ksisStudent).where(eq(ksisStudent.centreId, centreId));
    await tx.insert(ksisStudent).values(students.map((s) => ({ ...s, centreId })));
  });

  const recheckedRows = await recheckWaiting(centreId);

  return NextResponse.json({ students: students.length, recheckedRows });
}
