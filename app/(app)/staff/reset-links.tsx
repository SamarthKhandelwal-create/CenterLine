'use client';

import { useState, useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { resetLinkFor } from './actions';

type Person = { id: string; name: string; email: string };

/**
 * A reset link an instructor can read out or paste into a message, for a password
 * nobody can remember. Shown on screen because the emailed reset only works once an
 * email provider is set up, and until then nothing arrives.
 */
export function ResetLinks({ people, emailWorks }: { people: Person[]; emailWorks: boolean }) {
  const [pending, start] = useTransition();
  const [link, setLink] = useState<{ url: string; name: string } | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Password reset links</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Makes a link that lets one person choose a new password. It works once and expires in an
          hour. Hand it over in person, or paste it into a message you trust.
          {!emailWorks && (
            <>
              {' '}
              <strong>No email provider is set up on this site</strong>, so the
              &ldquo;Forgot your password?&rdquo; link sends nothing. This is the way in until one is.
            </>
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {people.map((p) => (
            <Button
              key={p.id}
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => {
                setError('');
                setCopied(false);
                setLink(null);
                start(async () => {
                  const res = await resetLinkFor(p.id);
                  if (res.error || !res.url) setError(res.error ?? 'Could not make a link.');
                  else setLink({ url: res.url, name: res.name ?? p.name });
                });
              }}
            >
              {p.name}
            </Button>
          ))}
          {people.length === 0 && <p className="text-sm text-muted-foreground">Nobody has an account at this centre yet.</p>}
        </div>
        {error && <p className="text-sm text-red-700">{error}</p>}
        {link && (
          <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3">
            <p className="text-sm font-medium">New password link for {link.name}</p>
            <p className="break-all font-mono text-xs">{link.url}</p>
            <div className="flex items-center gap-3">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  void navigator.clipboard.writeText(link.url).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  );
                }}
              >
                {copied ? 'Copied' : 'Copy link'}
              </Button>
              <span className="text-xs text-muted-foreground">
                Works once, expires in an hour. Making another one cancels this.
              </span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
