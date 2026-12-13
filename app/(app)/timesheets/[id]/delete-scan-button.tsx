'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { deleteScan } from '../actions';

/** Only shown for a scan with nothing in KSIS; the server checks that again. */
export function DeleteScanButton({ uploadId, fileName }: { uploadId: string; fileName: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState('');

  return (
    <div className="text-right">
      <button
        type="button"
        disabled={pending}
        className="text-sm text-red-700 underline underline-offset-4 disabled:opacity-50"
        onClick={() => {
          if (!confirm(`Delete "${fileName}" and all its rows? This cannot be undone.`)) return;
          start(async () => {
            const res = await deleteScan(uploadId);
            if (res.error) setError(res.error);
            else router.push('/timesheets');
          });
        }}
      >
        {pending ? 'Deleting…' : 'Delete this scan'}
      </button>
      {error && <p className="text-sm text-red-700">{error}</p>}
    </div>
  );
}
