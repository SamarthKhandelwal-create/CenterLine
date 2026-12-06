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
  const [stage, setStage] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const form = new FormData(e.currentTarget);
      const file = form.get('file');
      if (!(file instanceof File) || !file.size) {
        setError('Choose the scanned time sheet PDF.');
        return;
      }
      // Sent in 3 MB parts: the hosted site refuses anything over 4.5 MB in one request.
      // 3 MB is a multiple of 3 bytes, which lets the server join the parts as base64.
      const PART = 3 * 1024 * 1024;
      const call = async (url: string, init: RequestInit) => {
        const res = await fetch(url, { method: 'POST', ...init });
        const json = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
        if (!res.ok || json.error) throw new Error(json.error ?? 'The scan could not be uploaded.');
        return json;
      };
      const begun = await call('/api/timesheets/upload?step=begin', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: file.name, classDate: String(form.get('classDate') ?? ''), size: file.size }),
      });
      const parts = Math.ceil(file.size / PART);
      for (let i = 0; i < parts; i++) {
        setStage(`Uploading… ${Math.round(((i + 1) / parts) * 100)}%`);
        await call(`/api/timesheets/upload?step=part&id=${begun.id}&i=${i}`, { body: file.slice(i * PART, (i + 1) * PART) });
      }
      setStage('Reading pages… (about a minute)');
      const done = await call(`/api/timesheets/upload?step=finish&id=${begun.id}`, {});
      router.push(`/timesheets/${done.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      setStage(null);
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
        {busy ? (stage ?? 'Starting…') : 'Read sheets'}
      </Button>
      {error && <p className="w-full text-sm text-red-700">{error}</p>}
    </form>
  );
}
