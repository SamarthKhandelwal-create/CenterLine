'use client';

import { useActionState, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  MAX_EXPECTED_MINUTES,
  MIN_EXPECTED_MINUTES,
  expectedMinutesFor,
  type SubjectTimes,
} from '@/lib/students/expected-minutes';
import { applySubjectTimesAction, type SubjectTimesState } from './actions';

type Student = { subjects: string[]; expectedMinutes: number };

function readMinutes(raw: string): number | null {
  const n = Number(raw);
  return raw.trim() !== '' && Number.isInteger(n) && n >= MIN_EXPECTED_MINUTES && n <= MAX_EXPECTED_MINUTES
    ? n
    : null;
}

/**
 * The centre's time by subject count, and the button that re-times every student to it.
 *
 * The count of students who will change is worked out here, from the same function the
 * server uses, so the instructor sees what "apply to all" means — including students
 * who were given their own time — before anything is written.
 */
export function SubjectTimesPanel({ times, students }: { times: SubjectTimes; students: Student[] }) {
  const [one, setOne] = useState(String(times.oneSubjectMinutes));
  const [two, setTwo] = useState(String(times.twoSubjectMinutes));
  const [state, formAction, pending] = useActionState<SubjectTimesState, FormData>(
    applySubjectTimesAction,
    {},
  );

  const oneMinutes = readMinutes(one);
  const twoMinutes = readMinutes(two);

  const preview = useMemo(() => {
    if (oneMinutes === null || twoMinutes === null) return null;
    const next = { oneSubjectMinutes: oneMinutes, twoSubjectMinutes: twoMinutes };
    let single = 0;
    let multi = 0;
    let changing = 0;
    for (const s of students) {
      if (s.subjects.length >= 2) multi += 1;
      else single += 1;
      if (expectedMinutesFor(s.subjects, next) !== s.expectedMinutes) changing += 1;
    }
    return { single, multi, changing };
  }, [students, oneMinutes, twoMinutes]);

  return (
    <Card>
      <CardContent className="pt-5">
        <form action={formAction} className="flex flex-wrap items-end gap-x-6 gap-y-4">
          <div className="min-w-[14rem] flex-1 space-y-1">
            <h2 className="font-semibold">Time per subject count</h2>
            <p className="max-w-prose text-sm text-muted-foreground">
              How long each student stays. The floor timers, the kiosk’s early check-out
              rule and its re-entry rule all follow it. One student can still be given
              their own time on their page.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="oneSubjectMinutes">1 subject</Label>
            <div className="flex items-center gap-2">
              <Input
                id="oneSubjectMinutes"
                name="oneSubjectMinutes"
                type="number"
                inputMode="numeric"
                min={MIN_EXPECTED_MINUTES}
                max={MAX_EXPECTED_MINUTES}
                value={one}
                onChange={(e) => setOne(e.target.value)}
                className="w-20 tabular-nums"
                required
              />
              <span className="text-sm text-muted-foreground">min</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="twoSubjectMinutes">2 subjects</Label>
            <div className="flex items-center gap-2">
              <Input
                id="twoSubjectMinutes"
                name="twoSubjectMinutes"
                type="number"
                inputMode="numeric"
                min={MIN_EXPECTED_MINUTES}
                max={MAX_EXPECTED_MINUTES}
                value={two}
                onChange={(e) => setTwo(e.target.value)}
                className="w-20 tabular-nums"
                required
              />
              <span className="text-sm text-muted-foreground">min</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <Button type="submit" disabled={pending || preview === null}>
              {pending ? 'Applying…' : 'Apply to all students'}
            </Button>
          </div>

          <p className="basis-full text-sm" aria-live="polite">
            {state.error ? (
              <span role="alert" className="font-medium text-destructive">
                {state.error}
              </span>
            ) : state.ok &&
              !pending &&
              oneMinutes === times.oneSubjectMinutes &&
              twoMinutes === times.twoSubjectMinutes ? (
              <span className="font-medium text-emerald-700">
                Saved. {state.changed === 0 ? 'Every student already had that time.' : `${state.changed} ${state.changed === 1 ? 'student' : 'students'} updated.`}
              </span>
            ) : preview === null ? (
              <span className="text-muted-foreground">
                Enter whole minutes between {MIN_EXPECTED_MINUTES} and {MAX_EXPECTED_MINUTES}.
              </span>
            ) : (
              <span className="text-muted-foreground">
                {preview.single} with one subject, {preview.multi} with two or more.{' '}
                {preview.changing === 0
                  ? 'Nobody’s time would change.'
                  : `${preview.changing} ${preview.changing === 1 ? 'student’s time' : 'students’ times'} will change, including any set by hand.`}
              </span>
            )}
          </p>
        </form>
      </CardContent>
    </Card>
  );
}
