'use client';

import { usePathname } from 'next/navigation';
import { Button } from '@/components/ui/button';

export type SwitcherCentre = { id: string; label: string };

/**
 * The strip under the header for someone who works in more than one centre: which
 * centre every page below is showing, and one press to change it. A plain form post
 * (app/api/auth/switch-centre), so it works without JavaScript; the current page goes
 * with it so the switch lands on the same screen at the other centre.
 */
export function CentreSwitcher({ activeId, centres }: { activeId: string; centres: SwitcherCentre[] }) {
  const pathname = usePathname();
  return (
    <form
      method="post"
      action="/api/auth/switch-centre"
      className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-2 px-4 py-2"
    >
      <input type="hidden" name="from" value={pathname || '/floor'} />
      <span className="text-sm text-muted-foreground">Centre:</span>
      {centres.map((c) =>
        c.id === activeId ? (
          <span
            key={c.id}
            aria-current="true"
            className="inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground"
          >
            {c.label}
          </span>
        ) : (
          <Button key={c.id} type="submit" name="centreId" value={c.id} variant="outline" size="sm">
            Switch to {c.label}
          </Button>
        ),
      )}
    </form>
  );
}
