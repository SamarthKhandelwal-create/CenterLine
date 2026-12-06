'use client';

import { useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { forgetSpelling } from './actions';

export function ForgetButton({ written }: { written: string }) {
  const [pending, start] = useTransition();
  return (
    <Button size="sm" variant="ghost" disabled={pending} onClick={() => start(() => forgetSpelling(written))}>
      Remove
    </Button>
  );
}
