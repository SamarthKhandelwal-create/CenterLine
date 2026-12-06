'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

type Status = {
  job: {
    id: string;
    mode: string;
    status: string;
    live: boolean;
    message: string | null;
    log: string[];
    stopRequested: boolean;
    startedBy: string;
  } | null;
  ready: number;
  undos: number;
};

const LABEL: Record<string, string> = {
  starting: 'Opening the KSIS window…',
  waiting_login: 'Waiting for you to sign in to KSIS',
  working: 'Working',
  watching: 'Watching for newly reviewed rows',
  stopped: 'Finished',
  failed: 'Stopped',
};

/**
 * Start and stop KSIS sessions without a terminal. Polls while a session is open so
 * the instructor sees each row go in, and refreshes the page as rows change state.
 */
export function KsisPanel() {
  const router = useRouter();
  const [s, setS] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch('/api/timesheets/ksis', { cache: 'no-store' }).catch(() => null);
    if (res?.ok) setS((await res.json()) as Status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const live = s?.job?.live ?? false;
  const logLength = s?.job?.log.length ?? 0;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [live, load]);
  // New log lines mean rows changed: refresh the lists underneath.
  useEffect(() => {
    if (logLength) router.refresh();
  }, [logLength, router]);

  async function act(body: object) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/timesheets/ksis', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(json.error ?? 'That did not work.');
      await load();
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const job = s?.job;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">KSIS</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!live && (
          <>
            <p>
              {s ? (
                <>
                  <strong>{s.ready}</strong> {s.ready === 1 ? 'row is' : 'rows are'} ready for KSIS
                  {s.undos > 0 && (
                    <>
                      , and <strong>{s.undos}</strong> {s.undos === 1 ? 'entry is' : 'entries are'} waiting to be undone
                    </>
                  )}
                  .
                </>
              ) : (
                'Loading…'
              )}
            </p>
            <p className="text-muted-foreground">
              Either button opens a separate KSIS window. The first time, sign in there; after that it stays signed in
              until KSIS ends the session. CenterLine never sees your KSIS password. Only grades are ever changed.
            </p>
            {!confirming ? (
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={busy} onClick={() => act({ action: 'start', mode: 'check' })}>
                  Check against KSIS (changes nothing)
                </Button>
                <Button disabled={busy || !s || (s.ready === 0 && s.undos === 0)} onClick={() => setConfirming(true)}>
                  Enter into KSIS
                </Button>
              </div>
            ) : (
              <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3">
                <p>
                  This will type grades into KSIS for the {s?.ready ?? 0} ready {s?.ready === 1 ? 'row' : 'rows'}
                  {s?.undos ? ` and undo ${s.undos} earlier ${s.undos === 1 ? 'entry' : 'entries'}` : ''}, and keep the
                  window open to enter rows as you finish reviewing them. Every change is recorded and can be undone.
                </p>
                <div className="flex gap-2">
                  <Button disabled={busy} onClick={() => act({ action: 'start', mode: 'enter' })}>
                    Yes, enter grades
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </>
        )}

        {job && (
          <div className={`rounded-md border p-3 ${job.status === 'failed' ? 'border-red-300 bg-red-50' : 'bg-muted/40'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-medium">
                  {job.mode === 'enter' ? 'Entering grades' : 'Checking only'} · {LABEL[job.status] ?? job.status}
                </span>
                {job.message && <p className="mt-1">{job.message}</p>}
              </div>
              {live && (
                <Button variant="destructive" size="sm" disabled={busy || job.stopRequested} onClick={() => act({ action: 'stop' })}>
                  {job.stopRequested ? 'Stopping after this student…' : 'Stop'}
                </Button>
              )}
            </div>
            {job.log.length > 0 && (
              <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto font-mono text-xs text-muted-foreground">
                {job.log.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {error && <p className="text-red-700">{error}</p>}
      </CardContent>
    </Card>
  );
}
