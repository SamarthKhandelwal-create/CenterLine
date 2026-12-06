'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export function UploadForm() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/timesheets/upload', { method: 'POST', body: new FormData(e.currentTarget) });
      const json = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (json.id) router.push(`/timesheets/${json.id}`);
      else setError(json.error ?? 'The scan could not be read.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3">
      <div className="space-y-1">
        <Label htmlFor="file">Scanned time sheets (PDF)</Label>
        <Input id="file" name="file" type="file" accept="application/pdf" required disabled={busy} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="classDate">Class date</Label>
        <Input id="classDate" name="classDate" type="date" disabled={busy} />
        <p className="text-xs text-muted-foreground">Leave blank to use the date written on the sheets.</p>
      </div>
      <Button type="submit" disabled={busy}>
        {busy ? 'Reading pages… (about a minute)' : 'Read sheets'}
      </Button>
      {error && <p className="w-full text-sm text-red-700">{error}</p>}
    </form>
  );
}
