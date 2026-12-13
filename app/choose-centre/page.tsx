import { redirect } from 'next/navigation';
import { requireSession } from '@/lib/auth/current-user';
import { centresFor } from '@/lib/auth/centre-access';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

export const dynamic = 'force-dynamic';

/**
 * The first screen after signing in for someone who runs more than one centre. Each
 * centre then works as if it were its own account: every page shows that centre only,
 * until she comes back here ("Switch centre" in the header) and picks the other.
 * Time-sheet uploads are the one exception: a scan of both centres' sheets can go in
 * from either, and each page goes to the centre written at its top.
 *
 * The choice is a plain form post to /api/auth/switch-centre, which checks the account
 * really has that centre before naming it in the session cookie.
 */
export default async function ChooseCentrePage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { user, centre } = await requireSession();
  const centres = await centresFor(user);
  const { next } = await searchParams;
  const after = next && next.startsWith('/') && !next.startsWith('//') ? next : '/floor';
  if (centres.length < 2) redirect(after);

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/40 p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <h1 className="text-3xl font-semibold tracking-tight">Centerline</h1>
          <p className="mt-1 text-sm text-muted-foreground">Which centre are you working in?</p>
        </div>
        <Card>
          <CardContent className="pt-6">
            <form method="post" action="/api/auth/switch-centre" className="space-y-3">
              <input type="hidden" name="from" value={after} />
              {centres.map((c) => (
                <Button
                  key={c.id}
                  type="submit"
                  name="centreId"
                  value={c.id}
                  variant={c.id === centre.id ? 'default' : 'outline'}
                  className="h-12 w-full text-base"
                >
                  {c.name}
                </Button>
              ))}
            </form>
            <form method="post" action="/api/auth/logout" className="mt-4 text-center">
              <button
                type="submit"
                className="text-sm text-muted-foreground underline-offset-4 hover:underline"
              >
                Sign out
              </button>
            </form>
          </CardContent>
        </Card>
        <p className="mt-4 text-center text-xs text-muted-foreground">
          You can change centre later from <span className="font-medium">Switch centre</span> at the top of
          any page.
        </p>
      </div>
    </main>
  );
}
