'use client';

import { useState, useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { setNicknames, setTransfers } from '../actions';

/** Students in another centre's KSIS: their rows move to that centre and are entered there. */
export function TransfersForm({ targetCentreId, targetName, initial }: { targetCentreId: string; targetName: string; initial: string[] }) {
  const [text, setText] = useState(initial.join('\n'));
  const [pending, start] = useTransition();
  const [done, setDone] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <textarea
        className="min-h-[110px] w-full rounded-md border bg-background p-2 font-mono text-sm"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'One student per line, as written on the sheets'}
        aria-label={`Students in ${targetName}'s KSIS`}
      />
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const res = await setTransfers(targetCentreId, text);
              setDone(res.error ?? `Saved ${res.saved}. ${res.moved} ${res.moved === 1 ? 'row' : 'rows'} moved to ${targetName}.`);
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

/** "Liam = William": a sheet that says Liam is the KSIS student William. */
export function NicknamesForm({ initial }: { initial: string[] }) {
  const [text, setText] = useState(initial.join('\n'));
  const [pending, start] = useTransition();
  const [done, setDone] = useState<{ msg: string; problems: string[] } | null>(null);
  return (
    <div className="space-y-2">
      <textarea
        className="min-h-[110px] w-full rounded-md border bg-background p-2 font-mono text-sm"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'Nickname = KSIS name, one per line, e.g.\nLiam = William\nAJM = Aldren'}
        aria-label="Nicknames"
      />
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const res = await setNicknames(text);
              setDone({ msg: `Saved ${res.saved}. Waiting rows were checked again.`, problems: res.problems });
            })
          }
        >
          {pending ? 'Saving…' : 'Save nicknames'}
        </Button>
        {done && <span className="text-sm text-emerald-800">{done.msg}</span>}
      </div>
      {done?.problems.length ? (
        <ul className="list-disc pl-5 text-sm text-red-700">
          {done.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
