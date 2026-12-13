import { describe, expect, it } from 'vitest';
import {
  centreUnsureNote,
  isCentreUnsureNote,
  matchCentreName,
  placePage,
  type CentreOption,
} from '@/lib/timesheets/centre-name';

const NORTH: CentreOption = { id: 'north', name: 'Kumon of Liberty Township - North' };
const MASON: CentreOption = { id: 'mason', name: 'Kumon of Mason West' };
const LIBERTY: CentreOption = { id: 'liberty', name: 'Kumon of Liberty Township' };
const ANDERSON: CentreOption = { id: 'anderson', name: 'Kumon of Anderson' };
const OWNER = [NORTH, MASON];

/** The page header → centre matcher, with the owner's real centre names. */
describe('which of her centres a page header names', () => {
  it.each([
    'Mason',
    'Mason West',
    'MASON W.',
    'Kumon of Mason West',
    'Kumon - Mason West Time Sheet',
    'MW',
    'Masen West',
    'Mason, OH',
  ])('"%s" is Mason West', (written) => {
    expect(matchCentreName(written, OWNER)?.id).toBe('mason');
  });

  it.each([
    'North',
    'Liberty North',
    'Liberty Twp North',
    'Liberty Township - North',
    'Kumon of Liberty Township - North',
    'LTN',
    'LT North',
    'Libery North',
    'N. Liberty',
    // Her other centre is Mason West, so "Liberty" can only be North.
    'Liberty',
  ])('"%s" is Liberty Township - North', (written) => {
    expect(matchCentreName(written, OWNER)?.id).toBe('north');
  });

  it.each(['', '   ', 'Kumon', 'Time sheet', 'West Chester', 'Anderson', 'Kumon of Anderson', 'Mason North'])(
    'cannot tell from "%s"',
    (written) => {
      expect(matchCentreName(written, OWNER)).toBeNull();
    },
  );

  it('never answers with a centre she does not have', () => {
    // Anderson is a real centre, but not one of hers.
    expect(matchCentreName('Anderson', OWNER)).toBeNull();
    expect(matchCentreName('Anderson', [...OWNER, ANDERSON])?.id).toBe('anderson');
  });

  it('tells the plain Liberty centre from North only when the name is complete', () => {
    const both = [NORTH, LIBERTY];
    expect(matchCentreName('Liberty Township', both)?.id).toBe('liberty');
    expect(matchCentreName('Liberty Township North', both)?.id).toBe('north');
    expect(matchCentreName('North', both)?.id).toBe('north');
    // Either centre could be meant.
    expect(matchCentreName('Liberty', both)).toBeNull();
  });
});

describe('where a page goes', () => {
  it('goes to the centre named at its top', () => {
    expect(placePage(['Mason West', 'Mason West'], NORTH, OWNER)).toEqual({ centre: MASON, unsure: false, written: 'Mason West' });
  });

  it('uses the cross-check reading when the first saw no name', () => {
    expect(placePage(['', 'North'], MASON, OWNER)).toEqual({ centre: NORTH, unsure: false, written: 'North' });
  });

  it('stays at the upload centre, unsure, when no centre is named', () => {
    expect(placePage(['', null], NORTH, OWNER)).toEqual({ centre: NORTH, unsure: true, written: '' });
    expect(placePage(['Smudge'], MASON, OWNER)).toEqual({ centre: MASON, unsure: true, written: 'Smudge' });
  });

  it('is unsure when the two readings name different centres', () => {
    expect(placePage(['Mason', 'North'], NORTH, OWNER)).toMatchObject({ centre: NORTH, unsure: true });
  });

  it('never asks someone with one centre', () => {
    expect(placePage(['Mason West'], NORTH, [NORTH])).toEqual({ centre: NORTH, unsure: false, written: 'Mason West' });
    expect(placePage([''], NORTH, [NORTH])).toMatchObject({ centre: NORTH, unsure: false });
  });

  it('notes on the row why it is waiting, recognisably', () => {
    const note = centreUnsureNote('Smudge', 'Kumon of Mason West');
    expect(note).toContain('"Smudge"');
    expect(note).toContain('kept at Kumon of Mason West');
    expect(isCentreUnsureNote(note)).toBe(true);
    expect(isCentreUnsureNote(centreUnsureNote('', 'X'))).toBe(true);
    expect(isCentreUnsureNote('Marks unclear')).toBe(false);
  });
});
