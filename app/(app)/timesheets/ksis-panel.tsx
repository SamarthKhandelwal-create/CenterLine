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
  requested: 'Waiting for the centre computer',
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

  const load = useCallback(async () => {
    const res = await fetch('/api/timesheets/ksis', { cache: 'no-store' }).catch(() => null);
    if (res?.ok) setS((await res.json()) as Status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const live = s?.job?.live ?? false;
  // Always keep an eye on KSIS: sessions now start on their own (after an upload or a
  // fix), so the page cannot wait to be told. Faster while one is running.
  useEffect(() => {
    const t = setInterval(() => void load(), live ? 3000 : 8000);
    return () => clearInterval(t);
  }, [live, load]);
  // Anything that changes the rows — a session starting or ending, a row going in, the
  // ready count moving — refreshes the lists underneath.
  const changeKey = s ? `${s.job?.id}:${s.job?.status}:${s.job?.log.length ?? 0}:${s.ready}` : '';
  useEffect(() => {
    if (changeKey) router.refresh();
  }, [changeKey, router]);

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
              Grades go into KSIS by themselves as soon as a scan is read or a row is fixed. A separate KSIS window opens
              while it works; sign in there only if it asks. Only grades are ever changed. Use the button to retry.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy || !s} onClick={() => act({ action: 'start', mode: 'enter' })}>
                Enter into KSIS
              </Button>
              <Button variant="outline" disabled={busy || !s} onClick={() => act({ action: 'retry' })}>
                Retry held rows
              </Button>
            </div>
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
