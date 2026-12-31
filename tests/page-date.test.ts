import { describe, expect, it } from 'vitest';
import { cluster, datesInComment, guessFromComments, guessFromKsis } from '@/lib/timesheets/page-date';

// A scan uploaded on 12/13/26 whose page 1 is really early November: the case this
// exists for (the Date box read "4/14" and put a grade on an April row).
const UPLOADED = '2026-12-13';

describe('dates written in the Comments column', () => {
  it('reads m/d and m/d/yy, and ignores what is not a date', () => {
    expect(datesInComment('did the 11/3 packet', UPLOADED)).toEqual(['2026-11-03']);
    expect(datesInComment('11/3/26 homework', UPLOADED)).toEqual(['2026-11-03']);
    expect(datesInComment('C 146-150', UPLOADED)).toEqual([]);
    expect(datesInComment('', UPLOADED)).toEqual([]);
    expect(datesInComment(null, UPLOADED)).toEqual([]);
  });

  it('reads a date after the upload as last year, and drops the impossible', () => {
    expect(datesInComment('12/20', '2027-01-05')).toEqual(['2026-12-20']);
    expect(datesInComment('13/40', UPLOADED)).toEqual([]);
    // Older than the window: not evidence about this scan.
    expect(datesInComment('1/5', UPLOADED)).toEqual([]);
  });
});

describe('guessing a page date', () => {
  it('needs two comments that agree', () => {
    expect(guessFromComments(['11/3', 'did 11/3', null, 'C146'], UPLOADED)).toEqual({ date: '2026-11-03', agree: 2, of: 2 });
    expect(guessFromComments(['11/3', null, null], UPLOADED)).toBeNull();
  });

  it('refuses when the comments disagree', () => {
    expect(guessFromComments(['11/3', '5/2', '8/19'], UPLOADED)).toBeNull();
  });

  it('takes days within a week of each other as the same class day', () => {
    // A page's rows land on nearby planned days; the most common one is the page's date.
    expect(guessFromKsis(['2026-11-03', '2026-11-05', '2026-11-03'])).toEqual({ date: '2026-11-03', agree: 3, of: 3 });
  });

  it('needs three rows from KSIS, and at least half of them', () => {
    expect(guessFromKsis(['2026-11-03', '2026-11-03'])).toBeNull();
    expect(guessFromKsis(['2026-11-03', '2026-11-03', '2026-11-03', '2026-02-01', '2026-05-09', '2026-08-14', '2026-09-30'])).toBeNull();
  });

  it('ignores a single stray day', () => {
    expect(guessFromKsis(['2026-11-03', '2026-11-04', '2026-11-03', '2026-04-14'])).toEqual({ date: '2026-11-03', agree: 3, of: 4 });
  });

  it('cluster takes the latest day when two are equally common', () => {
    expect(cluster(['2026-11-03', '2026-11-05', '2026-11-03', '2026-11-05'], 3)?.date).toBe('2026-11-05');
  });
});
