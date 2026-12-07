'use client';

import { useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { cancelUndoInKsis, undoInKsis } from '../actions';

export function UndoButton({ uploadId, rowId, status }: { uploadId: string; rowId: string; status: string }) {
  const [pending, start] = useTransition();
  if (status === 'applied' || status === 'undo_failed') {
    return (
      <Button size="sm" variant="outline" disabled={pending} onClick={() => start(async () => void (await undoInKsis(uploadId, rowId)))}>
        {pending ? 'Asking…' : 'Undo'}
      </Button>
    );
  }
  if (status === 'undo_requested') {
    return (
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => start(async () => void (await cancelUndoInKsis(uploadId, rowId)))}>
        Cancel undo
      </Button>
    );
  }
  return null;
}
