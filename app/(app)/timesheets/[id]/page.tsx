import Link from 'next/link';
import { notFound } from 'next/navigation';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { ksisChange, timesheetRow, timesheetRowVersion, timesheetUpload } from '@/db/schema';
import { requireInstructor } from '@/lib/auth/current-user';
import { centresFor, shortCentreName } from '@/lib/auth/centre-access';
import { loadRoster, fieldsOf } from '@/lib/timesheets/service';
import type { ExtractedRow } from '@/lib/timesheets/extract';
import type { Candidate } from '@/lib/timesheets/classify';
import { KsisPanel } from '../ksis-panel';
import { DeleteScanButton } from './delete-scan-button';
import { ClassDateForm, RowCard, type ChangeView, type RowView, type VersionView } from './row-card';

export const dynamic = 'force-dynamic';

const SECTIONS: { status: string; title: string; blurb: string }[] = [
  {
    status: 'needs_review',
    title: 'Needs you',
    blurb: 'Students in KSIS whose row has a problem. Each says why. Write a note, use Fix, or press Ignore — a fixed row goes into KSIS by itself.',
  },
  { status: 'unmatched', title: 'Not in KSIS', blurb: 'Students who are not in KSIS. Listed only — nothing to do, and never entered. If one is really a misspelled KSIS student, write a note or use Fix.' },
  {
    status: 'ready',
    title: 'Going into KSIS',
    blurb: 'Readable and placed, and being typed into KSIS now. Each is checked against the packet KSIS planned for the day first; rows marked “KSIS will confirm” go in only if the score card settles who it is.',
  },
  { status: 'entered', title: 'Entered in KSIS', blurb: '' },
  { status: 'already_entered', title: 'Already in KSIS', blurb: 'KSIS already had exactly these grades; nothing was typed.' },
  { status: 'ignored', title: 'Skipped', blurb: 'Not entered: crossed off on the sheet (already in KSIS), practice packets, or ignored by you.' },
];

export default async function TimesheetUploadPage({ params }: { params: Promise<{ id: string }> }) {
  const { centre, user } = await requireInstructor();
  const { id } = await params;
  const [upload] = await db
    .select()
    .from(timesheetUpload)
    .where(and(eq(timesheetUpload.id, id), eq(timesheetUpload.centreId, centre.id)));
  if (!upload) notFound();

  const rows = await db.select().from(timesheetRow).where(eq(timesheetRow.uploadId, id)).orderBy(asc(timesheetRow.page), asc(timesheetRow.line));
  const ids = rows.map((r) => r.id);
  const versions = ids.length
    ? await db.select().from(timesheetRowVersion).where(inArray(timesheetRowVersion.rowId, ids)).orderBy(asc(timesheetRowVersion.version))
    : [];
  const changes = ids.length ? await db.select().from(ksisChange).where(inArray(ksisChange.rowId, ids)).orderBy(desc(ksisChange.createdAt)) : [];

  const roster = await loadRoster(centre.id);
  const rosterOptions = roster
    .map((s) => ({ guid: s.studentGuid, label: `${s.name} — ${s.subjects.map((x) => `${x.subject} ${x.level}`).join(', ')}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const when = (d: Date) => d.toLocaleString('en-US', { timeZone: centre.timezone, month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  const views: RowView[] = rows.map((r) => {
    const raw = r.raw as ExtractedRow;
    const f = fieldsOf(r);
    const plan = r.ksisPlan as {
      kind?: string;
      partial?: { marked: number; planned: number };
      date?: string;
      level?: string;
      from?: number;
      to?: number;
      cells?: { col: number; value: string }[];
    } | null;
    const change = changes.find((c) => c.rowId === r.id && c.status !== 'undone');
    const vs: VersionView[] = versions
      .filter((v) => v.rowId === r.id)
      .map((v) => ({ version: v.version, action: v.action, summary: v.summary, actor: v.actor, at: when(v.createdAt) }));
    const cv: ChangeView | null = change
      ? {
          status: change.status,
          cardDate: change.cardDate,
          cells: (change.cells as { col: number; after: string }[]).map((c) => `col ${c.col}: ${c.after}`).join(', '),
          note: change.note,
        }
      : null;
    return {
      id: r.id,
      page: r.page,
      line: r.line,
      status: r.status,
      writtenName: raw.name,
      chosenGuid: r.chosenGuid,
      studentName: r.studentName,
      subject: f.subject,
      levelSheet: f.levelSheet,
      marks: f.marks,
      allPerfect: r.allPerfect,
      time: r.time ?? raw.time,
      comment: raw.comment,
      issues: r.issues as string[],
      warnings: r.warnings as string[],
      candidates: r.candidates as Candidate[],
      suggestedDate: r.suggestedDate,
      targetDate: r.targetDate,
      preview: plan?.kind === 'write' ? `${plan.date} · ${plan.level} ${plan.from}–${plan.to} · ${(plan.cells ?? []).map((c) => c.value).join(' ')}` : null,
      partial: plan?.partial ?? null,
      allowPartial: r.allowPartial,
      versions: vs,
      change: cv,
      classDate: r.classDate ?? upload.classDate,
      shortlist: r.confirm === 'plan' ? (r.shortlist as { studentName: string }[]).map((e) => e.studentName) : [],
    };
  });

  const count = (s: string) => views.filter((v) => v.status === s).length;
  const total = views.length;
  const touchedByYou = (v: RowView) => v.versions.some((x) => x.actor !== 'KSIS bot' && !x.actor.startsWith('Claude'));
  const automatic = views.filter((v) => ['ready', 'entered', 'already_entered'].includes(v.status) && !touchedByYou(v)).length;
  const needsYou = count('needs_review');
  const written = [...new Set((upload.datesWritten as string[]).filter(Boolean))];

  // A combined scan: pages headed with the owner's other centre went to that centre.
  // Looked up only among centres this account has, by the name such a scan is filed under.
  const others = (await centresFor(user)).filter((c) => c.id !== centre.id);
  const siblings = others.length
    ? await db
        .select({ id: timesheetUpload.id, centreId: timesheetUpload.centreId })
        .from(timesheetUpload)
        .where(
          and(
            inArray(timesheetUpload.centreId, others.map((c) => c.id)),
            eq(timesheetUpload.fileName, `From ${centre.name} (${upload.id.slice(0, 8)}): ${upload.fileName}`),
          ),
        )
    : [];
  const sentRows = siblings.length
    ? await db
        .selectDistinct({ uploadId: timesheetRow.uploadId, page: timesheetRow.page })
        .from(timesheetRow)
        .where(inArray(timesheetRow.uploadId, siblings.map((s) => s.id)))
    : [];
  const sentElsewhere = siblings
    .map((s) => ({
      centreId: s.centreId,
      name: shortCentreName(others.find((c) => c.id === s.centreId)?.name ?? ''),
      pages: sentRows.filter((r) => r.uploadId === s.id).map((r) => r.page).sort((a, b) => a - b),
    }))
    .filter((s) => s.pages.length > 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/timesheets" className="text-sm text-muted-foreground underline underline-offset-4">
            Time sheets
          </Link>
          <h1 className="text-2xl font-semibold tracking-tight">{upload.fileName}</h1>
          <p className="text-sm text-muted-foreground">
            {upload.pageCount} {upload.pageCount === 1 ? 'page' : 'pages'}
            {written.length > 0 && <> · date written on the sheets: {written.join(', ')}</>}
          </p>
          {upload.error && <p className="text-sm text-red-700">{upload.error}</p>}
        </div>
        <div className="flex flex-col items-end gap-2">
          <ClassDateForm uploadId={upload.id} classDate={upload.classDate} />
          <div className="flex gap-4">
            <a href={`/api/timesheets/${upload.id}/pdf`} target="_blank" rel="noreferrer" className="text-sm underline underline-offset-4">
              Open the scan
            </a>
            <a href={`/api/timesheets/unresolved?kind=needs-you&uploadId=${upload.id}`} className="text-sm underline underline-offset-4">
              Needs you (CSV)
            </a>
            <a href={`/api/timesheets/unresolved?kind=not-in-ksis&uploadId=${upload.id}`} className="text-sm underline underline-offset-4">
              Not in KSIS (CSV)
            </a>
          </div>
          {count('entered') === 0 && views.every((v) => !v.change) && <DeleteScanButton uploadId={upload.id} fileName={upload.fileName} />}
        </div>
      </div>

      {sentElsewhere.map((s) => (
        <div key={s.name} className="rounded-md border border-sky-300 bg-sky-50 p-3 text-sm">
          Rows for <strong>{s.name}</strong> on {s.pages.length === 1 ? 'page' : 'pages'} {s.pages.join(', ')} of this scan
          went to {s.name}, to be entered in its own KSIS.{' '}
          <form method="post" action="/api/auth/switch-centre" className="inline">
            <input type="hidden" name="from" value="/timesheets" />
            <button type="submit" name="centreId" value={s.centreId} className="font-medium underline underline-offset-4">
              Open {s.name} to see them
            </button>
          </form>
        </div>
      ))}

      {total > 0 && (
        <div className="grid gap-3 sm:grid-cols-4">
          <Stat label="Rows read" value={total} />
          <Stat label="Going in automatically" value={automatic} sub={`${Math.round((automatic / total) * 100)}% of rows`} />
          <Stat label="Need you" value={needsYou} sub={needsYou ? 'see below' : 'nothing to do'} tone={needsYou ? 'amber' : undefined} />
          <Stat label="Not in KSIS" value={count('unmatched')} sub="listed, never entered" />
        </div>
      )}

      <KsisPanel />

      {SECTIONS.map((s) => {
        const list = views.filter((v) => v.status === s.status);
        if (list.length === 0) return null;
        return (
          // Each section folds away; "Needs you" starts open because that is where the work is.
          <details key={s.status} open={s.status === 'needs_review'} className="group rounded-lg border bg-card shadow-sm">
            <summary className="flex cursor-pointer list-none items-start justify-between gap-3 p-6 [&::-webkit-details-marker]:hidden">
              <div>
                <h2 className="text-base font-semibold leading-none tracking-tight">
                  {s.title} ({list.length})
                </h2>
                {s.blurb && <p className="mt-1.5 text-sm text-muted-foreground">{s.blurb}</p>}
              </div>
              <span className="mt-0.5 shrink-0 text-sm text-muted-foreground">
                <span className="group-open:hidden">Show ▾</span>
                <span className="hidden group-open:inline">Hide ▴</span>
              </span>
            </summary>
            <div className="space-y-2 px-6 pb-6">
              {list.map((v) => (
                <RowCard key={v.id} uploadId={upload.id} row={v} roster={rosterOptions} />
              ))}
            </div>
          </details>
        );
      })}
    </div>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: number; sub?: string; tone?: 'amber' }) {
  return (
    <div className={`rounded-md border bg-background p-3 ${tone === 'amber' ? 'border-amber-300 bg-amber-50' : ''}`}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold">{value}</div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}
