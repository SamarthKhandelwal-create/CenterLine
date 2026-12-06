'use client';

import { useState, useTransition } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Candidate } from '@/lib/timesheets/classify';
import { cancelUndoInKsis, ignoreRow, noteRow, revertToVersion, saveRow, setClassDate, undoInKsis } from '../actions';

export type VersionView = { version: number; action: string; summary: string; actor: string; at: string };
export type ChangeView = { status: string; cardDate: string; cells: string; note: string | null };

export type RowView = {
  id: string;
  page: number;
  line: number;
  status: string;
  writtenName: string;
  chosenGuid: string | null;
  studentName: string | null;
  subject: string;
  levelSheet: string;
  marks: string;
  allPerfect: boolean;
  time: string;
  comment: string;
  issues: string[];
  warnings: string[];
  candidates: Candidate[];
  suggestedDate: string | null;
  targetDate: string | null;
  preview: string | null;
  partial: { marked: number; planned: number } | null;
  allowPartial: boolean;
  versions: VersionView[];
  change: ChangeView | null;
  classDate: string;
  /** Students the KSIS check will choose between, for a row whose student is not certain. */
  shortlist: string[];
};

type RosterOption = { guid: string; label: string };

export function RowCard({ uploadId, row, roster }: { uploadId: string; row: RowView; roster: RosterOption[] }) {
  const [editing, setEditing] = useState(row.status === 'needs_review');
  const [history, setHistory] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [noteDone, setNoteDone] = useState<string | null>(null);
  const [form, setForm] = useState({
    chosenGuid: row.chosenGuid ?? '',
    subject: row.subject,
    levelSheet: row.levelSheet,
    marks: row.marks,
    allPerfect: row.allPerfect,
  });
  const inKsis = row.status === 'entered';
  const done = inKsis || row.status === 'already_entered';
  const ignored = row.status === 'ignored';

  const go = (fn: () => Promise<{ error?: string } | void>) =>
    start(async () => {
      setError(null);
      const res = await fn();
      if (res && res.error) setError(res.error);
    });

  return (
    <div className={`rounded-md border bg-background p-3 ${ignored ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <span className="text-xs text-muted-foreground">
          page {row.page}, line {row.line}
        </span>
        <span className="font-medium">
          {row.writtenName}
          {row.studentName && <span className="font-normal text-muted-foreground"> → {row.studentName}</span>}
        </span>
        <span>{row.subject || '?'}</span>
        <span className="font-mono">{row.levelSheet || '—'}</span>
        <span className="font-mono">{row.allPerfect ? '(one line: all correct)' : row.marks || '—'}</span>
        {row.time && <span className="text-muted-foreground">{row.time} min</span>}
        {row.comment && <span className="italic text-muted-foreground">“{row.comment}”</span>}
        <span className="text-xs text-muted-foreground">{row.classDate}</span>
        {row.targetDate && <Badge variant="outline">enter on {row.targetDate}</Badge>}
        <span className="ml-auto flex gap-1">
          {!done && !editing && !ignored && (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              Fix
            </Button>
          )}
          {!inKsis && (
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => go(() => ignoreRow(uploadId, row.id, !ignored))}>
              {ignored ? 'Stop ignoring' : 'Ignore'}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setHistory(!history)}>
            History ({row.versions.length})
          </Button>
        </span>
      </div>

      {row.issues.length > 0 && !ignored && !done && (
        <ul className="mt-2 space-y-0.5 text-sm text-red-800">
          {row.issues.map((i) => (
            <li key={i}>• {i}</li>
          ))}
        </ul>
      )}
      {row.warnings.length > 0 && !ignored && (
        <ul className="mt-1 space-y-0.5 text-xs text-amber-800">
          {row.warnings.map((w) => (
            <li key={w}>• {w}</li>
          ))}
        </ul>
      )}
      {row.shortlist.length > 0 && row.status === 'ready' && (
        <p className="mt-1 text-xs text-sky-800">
          KSIS will confirm the student: {row.shortlist.join(' or ')}. Entered only if exactly one has this packet planned that day.
        </p>
      )}
      {row.preview && !done && <p className="mt-1 font-mono text-xs text-muted-foreground">KSIS check: would enter {row.preview}</p>}

      {row.change && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <span className="font-mono text-xs">
            In KSIS: {row.change.cardDate} · {row.change.cells}
          </span>
          {row.change.status === 'applied' && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => go(() => undoInKsis(uploadId, row.id))}>
              Undo in KSIS
            </Button>
          )}
          {row.change.status === 'undo_requested' && (
            <>
              <Badge variant="amber">Undo waiting for the next KSIS session</Badge>
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => go(() => cancelUndoInKsis(uploadId, row.id))}>
                Cancel undo
              </Button>
            </>
          )}
          {row.change.status === 'undo_failed' && <Badge variant="red">Undo did not complete: {row.change.note}</Badge>}
        </div>
      )}

      {row.suggestedDate && !row.targetDate && !done && !ignored && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <Button size="sm" disabled={pending} onClick={() => go(() => saveRow(uploadId, row.id, { targetDate: row.suggestedDate }))}>
            Enter on {row.suggestedDate} instead
          </Button>
          <span className="text-muted-foreground">KSIS planned these sheets for that day.</span>
        </div>
      )}
      {row.partial && !row.allowPartial && !done && !ignored && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <Button size="sm" variant="outline" disabled={pending} onClick={() => go(() => saveRow(uploadId, row.id, { allowPartial: true }))}>
            Paper checked: enter only the {row.partial.marked} sheets marked
          </Button>
          <span className="text-muted-foreground">Or correct the marks below.</span>
        </div>
      )}

      {(row.status === 'needs_review' || row.status === 'unmatched') && (
        <div className="mt-2 flex flex-col gap-2 sm:flex-row">
          <textarea
            className="min-h-[38px] flex-1 rounded-md border bg-background px-2 py-1.5 text-sm"
            rows={1}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={'Tell CenterLine what is right, e.g. "This is Omar, marks are --9--" or "practice packet"'}
            aria-label="Note for this row"
          />
          <Button
            size="sm"
            disabled={pending || !note.trim()}
            onClick={() =>
              start(async () => {
                setError(null);
                setNoteDone(null);
                const res = await noteRow(uploadId, row.id, note);
                if (res.error) setError(res.error);
                else {
                  setNoteDone(res.done ?? 'Done.');
                  setNote('');
                }
              })
            }
          >
            {pending ? 'Working…' : 'Apply note'}
          </Button>
        </div>
      )}
      {noteDone && <p className="mt-1 text-sm text-emerald-800">{noteDone}</p>}

      {editing && !done && !ignored && (
        <div className="mt-3 grid gap-2 sm:grid-cols-[2fr_1fr_1fr_1fr_auto]">
          <select
            className="h-9 rounded-md border bg-background px-2 text-sm"
            value={form.chosenGuid}
            onChange={(e) => setForm({ ...form, chosenGuid: e.target.value })}
            aria-label="Student"
          >
            <option value="">— match by name —</option>
            {row.candidates.length > 0 && (
              <optgroup label="Likely">
                {row.candidates.map((c) => (
                  <option key={c.studentGuid} value={c.studentGuid}>
                    {c.name} ({c.subject} {c.level})
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Everyone in KSIS">
              {roster.map((r) => (
                <option key={r.guid} value={r.guid}>
                  {r.label}
                </option>
              ))}
            </optgroup>
          </select>
          <select
            className="h-9 rounded-md border bg-background px-2 text-sm"
            value={form.subject}
            onChange={(e) => setForm({ ...form, subject: e.target.value })}
            aria-label="Subject"
          >
            <option value="">Subject?</option>
            <option value="M">Math</option>
            <option value="R">Reading</option>
          </select>
          <Input aria-label="Level-sheet" value={form.levelSheet} onChange={(e) => setForm({ ...form, levelSheet: e.target.value })} placeholder="Level-sheet, e.g. C146" />
          <Input aria-label="Marks" value={form.marks} onChange={(e) => setForm({ ...form, marks: e.target.value })} placeholder="Marks, e.g. --89" />
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={form.allPerfect} onChange={(e) => setForm({ ...form, allPerfect: e.target.checked })} />
              all correct
            </label>
            <Button
              size="sm"
              disabled={pending}
              onClick={() =>
                go(() => {
                  // Only what the instructor changed: an untouched field keeps using both readings.
                  const initial = { chosenGuid: row.chosenGuid ?? '', subject: row.subject, levelSheet: row.levelSheet, marks: row.marks, allPerfect: row.allPerfect };
                  const changed = Object.fromEntries(Object.entries(form).filter(([k, v]) => initial[k as keyof typeof initial] !== v));
                  return saveRow(uploadId, row.id, changed);
                })
              }
            >
              {pending ? 'Checking…' : 'Save'}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground sm:col-span-5">
            Marks: one <code>-</code> per correct sheet, <code>~</code> for a straight line through several correct sheets, a digit for
            each other sheet (9 = 90%). Choosing a student teaches CenterLine that spelling.
          </p>
        </div>
      )}

      {history && (
        <ol className="mt-3 space-y-1 border-l pl-3 text-xs">
          {row.versions.map((v, i) => (
            <li key={v.version} className="flex flex-wrap items-baseline gap-2">
              <span className="font-mono text-muted-foreground">v{v.version}</span>
              <span>{v.summary}</span>
              <span className="text-muted-foreground">
                — {v.actor}, {v.at}
              </span>
              {i < row.versions.length - 1 && !inKsis && (
                <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={pending} onClick={() => go(() => revertToVersion(uploadId, row.id, v.version))}>
                  Revert to this
                </Button>
              )}
            </li>
          ))}
          {inKsis && <li className="text-muted-foreground">To revert an entered row, undo it in KSIS first.</li>}
        </ol>
      )}
      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}

export function ClassDateForm({ uploadId, classDate }: { uploadId: string; classDate: string }) {
  const [value, setValue] = useState(classDate);
  const [pending, start] = useTransition();
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="text-muted-foreground">Class date</span>
      <Input type="date" className="h-8 w-40" value={value} onChange={(e) => setValue(e.target.value)} />
      {value !== classDate && (
        <Button size="sm" disabled={pending} onClick={() => start(() => setClassDate(uploadId, value))}>
          Save
        </Button>
      )}
    </div>
  );
}
