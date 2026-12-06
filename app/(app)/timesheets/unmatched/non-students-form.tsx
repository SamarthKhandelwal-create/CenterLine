'use client';

import { useState, useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { setNonStudents } from '../actions';

/** One name per line. Rows for these students go straight to Not in KSIS. */
export function NonStudentsForm({ initial }: { initial: string[] }) {
  const [text, setText] = useState(initial.join('\n'));
  const [pending, start] = useTransition();
  const [done, setDone] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <textarea
        className="min-h-[160px] w-full rounded-md border bg-background p-2 font-mono text-sm"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'One student per line, e.g.\nJordan M, R\nPriya R'}
        aria-label="Students not in KSIS"
      />
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const res = await setNonStudents(text);
              setDone(`Saved ${res.saved} ${res.saved === 1 ? 'name' : 'names'}. Waiting rows were checked again.`);
            })
          }
        >
          {pending ? 'Saving…' : 'Save list'}
        </Button>
        {done && <span className="text-sm text-emerald-800">{done}</span>}
      </div>
    </div>
  );
}
