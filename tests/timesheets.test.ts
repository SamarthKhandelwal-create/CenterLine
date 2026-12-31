import { describe, expect, it } from 'vitest';
import { parseLevelSheet, parseMarks, parseMinutes, percentReadings, scoreColumn } from '@/lib/timesheets/notation';
import { matchStudent, normaliseName, type RosterStudent } from '@/lib/timesheets/match';
import { packetHolding, planEntry, type CardRow } from '@/lib/timesheets/plan';
import { classifyRow, flagDuplicates, type RowFields } from '@/lib/timesheets/classify';

// Cases come from the Mason West scan of 12/2/26, the instructor's notes on it, and
// a KSIS score card. All names are made up.

describe('parseLevelSheet', () => {
  it('reads a plain level and sheet, dropping the page letter', () => {
    expect(parseLevelSheet('C146', 'M')).toEqual([{ level: 'C', sheet: 146 }]);
    expect(parseLevelSheet('2A146a', 'M')).toEqual([{ level: '2A', sheet: 146 }]);
  });

  it('offers every Roman-numeral reading for reading levels', () => {
    expect(parseLevelSheet('DI 81a', 'R')).toEqual([{ level: 'DI', sheet: 81 }]);
    expect(parseLevelSheet('D11 1a', 'R')).toEqual([
      { level: 'DI', sheet: 11 },
      { level: 'DII', sheet: 1 },
    ]);
    expect(parseLevelSheet('A116', 'M')).toEqual([{ level: 'A', sheet: 116 }]);
  });

  it('returns a bare sheet number with no level, and nothing for nonsense', () => {
    expect(parseLevelSheet('5a', 'R')).toEqual([{ level: '', sheet: 5 }]);
    expect(parseLevelSheet('', 'M')).toEqual([]);
    expect(parseLevelSheet('C450', 'M')).toEqual([]);
  });
});

describe('parseMarks', () => {
  it('reads one mark per sheet', () => {
    expect(parseMarks('--89')).toEqual({ kind: 'sheets', tokens: ['***', '***', '80', '90'] });
    expect(parseMarks('6666')).toEqual({ kind: 'sheets', tokens: ['69', '69', '69', '69'] });
  });

  it('reads a straight line as a run of correct sheets', () => {
    expect(parseMarks('8-6~')).toEqual({ kind: 'sheets', tokens: ['80', '***', '69', 'run'] });
    expect(parseMarks('100')).toEqual({ kind: 'sheets', tokens: ['run'] });
    expect(parseMarks('', true)).toEqual({ kind: 'sheets', tokens: ['run'] });
  });

  it('reads a two-digit mark as one sheet\'s percentage (the centre\'s rule)', () => {
    expect(parseMarks('90')).toEqual({ kind: 'sheets', tokens: ['90'] });
    expect(parseMarks('99')).toEqual({ kind: 'sheets', tokens: ['90'] });
    expect(parseMarks('86')).toEqual({ kind: 'sheets', tokens: ['80'] });
    expect(parseMarks('66')).toEqual({ kind: 'sheets', tokens: ['69'] });
    expect(parseMarks('-90-')).toEqual({ kind: 'sheets', tokens: ['***', '90', '***'] });
    expect(parseMarks('100~')).toEqual({ kind: 'sheets', tokens: ['run'] });
    expect(parseMarks('786').kind).toBe('sheets');
  });

  it('offers the percentage reading of dash-separated pairs for the KSIS packet to choose', () => {
    expect(percentReadings('-97-79-')).toEqual({ kind: 'sheets', tokens: ['***', '90', '***', '70', '***'] });
    expect(percentReadings('--89')).toEqual({ kind: 'sheets', tokens: ['***', '***', '80'] });
    expect(percentReadings('9-8')).toBeNull();
  });

  it('drops a trailing pen letter but refuses other junk', () => {
    expect(parseMarks('9-899a')).toEqual({ kind: 'sheets', tokens: ['90', '***', '80', '90', '90'] });
    expect(parseMarks('9?8').kind).toBe('unreadable');
    expect(parseMarks('').kind).toBe('none');
  });
});

describe('parseMinutes and scoreColumn', () => {
  it('reads minutes for display', () => {
    expect(parseMinutes('1:38')).toBe(98);
    expect(parseMinutes('-')).toBeNull();
  });
  it('puts a sheet in its position within the block of ten', () => {
    expect(scoreColumn(146)).toBe(6);
    expect(scoreColumn(131)).toBe(1);
  });
});

const roster: RosterStudent[] = [
  { studentGuid: 'nora', studentId: '1', name: 'Lindqvist Nora', subjects: [{ subject: 'M', classId: 'c1', level: 'C', currentNo: 160 }] },
  { studentGuid: 'arun-b', studentId: '2', name: 'Rao Arun', subjects: [{ subject: 'M', classId: 'c3', level: 'B', currentNo: 130 }] },
  { studentGuid: 'arun-2a', studentId: '3', name: 'Mehta Arun', subjects: [{ subject: 'M', classId: 'c4', level: '2A', currentNo: 150 }, { subject: 'R', classId: 'c5', level: '2A', currentNo: 150 }] },
  { studentGuid: 'mina', studentId: '4', name: 'Okafor Mina', subjects: [{ subject: 'M', classId: 'c6', level: 'A', currentNo: 120 }] },
  { studentGuid: 'dariusz', studentId: '5', name: 'Varga Dariusz', subjects: [{ subject: 'M', classId: 'c7', level: 'G', currentNo: 20 }] },
  { studentGuid: 'tomas', studentId: '6', name: 'Novak Tomas', subjects: [{ subject: 'M', classId: 'c8', level: 'D', currentNo: 90 }] },
  { studentGuid: 'isla', studentId: '7', name: 'Ferreira Isla', subjects: [{ subject: 'R', classId: 'c9', level: '2A', currentNo: 170 }] },
];

describe('matchStudent', () => {
  it('separates two students with the same first name by level', () => {
    const b = matchStudent(roster, 'Arun', 'M', 'B126a');
    const twoA = matchStudent(roster, 'Arun', 'M', '2A146a');
    expect(b.kind === 'matched' && b.best.student.studentGuid).toBe('arun-b');
    expect(twoA.kind === 'matched' && twoA.best.student.studentGuid).toBe('arun-2a');
  });

  it('calls it ambiguous when the level does not separate them', () => {
    expect(matchStudent(roster, 'Arun', 'M', 'F12').kind).toBe('ambiguous');
  });

  it('suggests, but never auto-matches, a badly spelled name whose level fits', () => {
    // "Marius" is Dariusz misspelled (Math G); "Essla" is not close enough to Isla.
    const r = matchStudent(roster, 'Marius', 'M', 'G11');
    expect(r.kind).toBe('ambiguous');
    if (r.kind === 'ambiguous') expect(r.candidates[0]?.student.studentGuid).toBe('dariusz');
    expect(matchStudent(roster, 'Essla', 'R', '176A').kind).not.toBe('matched');
  });

  it('reports a name nobody has — people not in KSIS', () => {
    for (const name of ['Quentin', 'Bjorn', 'Zelda', 'Hector', 'Ingrid', 'Ulrich']) {
      expect(matchStudent(roster, name, 'M', 'C91').kind).toBe('unmatched');
    }
  });
});

const f = (over: Partial<RowFields>): RowFields => ({
  name: 'Nora',
  subject: 'M',
  levelSheet: 'C146',
  marks: '-89-8',
  allPerfect: false,
  unclear: [],
  levelSheetCorrected: false,
  ...over,
});

describe('classifyRow', () => {
  it('marks a clean, matched row ready', () => {
    const c = classifyRow(f({}), roster);
    expect(c.status).toBe('ready');
    expect(c.classId).toBe('c1');
  });

  it('never enters a practice packet at another level (Mina, level B) without KSIS confirming it', () => {
    const c = classifyRow(f({ name: 'Mina', levelSheet: 'B21', marks: '9-' }), roster);
    expect(c.confirm).toBe('plan');
    expect(c.warnings.join()).toMatch(/not Okafor Mina's level.*practice packet/);
  });

  it('sends a name nobody has to unmatched', () => {
    expect(classifyRow(f({ name: 'Ignatius' }), roster).status).toBe('unmatched');
  });

  it('uses a remembered spelling ("Tomsa" is Tomas) once the instructor has taught it', () => {
    // Untaught, it is only a suggestion the KSIS check must confirm.
    expect(classifyRow(f({ name: 'Tomsa', levelSheet: 'D91', marks: '---' }), roster).confirm).toBe('plan');
    const aliases = new Map([[normaliseName('Tomsa'), 'tomas']]);
    const c = classifyRow(f({ name: 'Tomsa', levelSheet: 'D91', marks: '---' }), roster, null, aliases);
    expect(c.status).toBe('ready');
    expect(c.studentGuid).toBe('tomas');
  });

  it('holds unreadable or uncertain scores', () => {
    expect(classifyRow(f({ marks: '9?8' }), roster).status).toBe('needs_review');
    expect(classifyRow(f({ unclear: ['marks'] }), roster).status).toBe('needs_review');
  });

  it('lets the instructor choose between same-name students', () => {
    const chosen = classifyRow(f({ name: 'Arun', levelSheet: 'B126a', marks: '--' }), roster, 'arun-b');
    expect(chosen.status).toBe('ready');
  });
});

describe('flagDuplicates', () => {
  const r = (id: string, levelSheet: string) => ({ id, studentGuid: 'nora', subject: 'M', levelSheet, status: 'ready', issues: [] as string[] });
  it('allows several different packets for one student in a day', () => {
    expect(flagDuplicates([r('a', 'C146'), r('b', 'C151')]).map((x) => x.status)).toEqual(['ready', 'ready']);
  });
  it('lets the same packet through twice — repeats are planned', () => {
    expect(flagDuplicates([r('a', 'C146a'), r('b', 'C 146')]).map((x) => x.status)).toEqual(['ready', 'ready']);
  });
});

/** A November Math card shaped like a real KSIS one. */
function sampleCard(): CardRow[] {
  const blank = () => Array<string | null>(10).fill(null);
  return [
    { row: 0, date: '2026-11-17', ch: 'C', level: 'C', from: 146, to: 150, scores: blank() },
    { row: 1, date: '2026-11-18', ch: 'H', level: 'C', from: 151, to: 155, scores: blank() },
    { row: 2, date: '2026-11-19', ch: 'H', level: 'C', from: 156, to: 160, scores: blank() },
    { row: 3, date: '2026-11-20', ch: 'H', level: 'C', from: 131, to: 135, scores: ['90', '90', '***', '***', '***', null, null, null, null, null] },
  ];
}
const at = (classDate: string, sheet: number, marks: string, extra: object = {}) => ({
  classDate,
  levelSheets: [{ level: 'C', sheet }],
  marks: parseMarks(marks),
  ...extra,
});

describe('older work found further back on the card', () => {
  it('finds the one packet holding the sheet, and plans on it', () => {
    expect(packetHolding(sampleCard(), [{ level: 'C', sheet: 152 }])).toEqual({ date: '2026-11-18' });
    // Sheet date is weeks later; the found day is used, with a note saying so.
    const plan = planEntry(sampleCard(), at('2026-12-30', 151, '-89-8', { foundDate: '2026-11-18' }));
    expect(plan.kind).toBe('write');
    if (plan.kind === 'write') {
      expect(plan.date).toBe('2026-11-18');
      expect(plan.warnings.join(' ')).toContain('Older work');
    }
  });

  it('says when the card is already before the sheet, or holds it twice', () => {
    expect(packetHolding(sampleCard(), [{ level: 'C', sheet: 170 }])).toBe('passed');
    expect(packetHolding(sampleCard(), [{ level: 'D', sheet: 1 }])).toBe('none');
    const twice = [...sampleCard(), { row: 4, date: '2026-11-21', ch: 'H', level: 'C', from: 151, to: 155, scores: Array<string | null>(10).fill(null) }];
    expect(packetHolding(twice, [{ level: 'C', sheet: 152 }])).toEqual({ ambiguous: ['2026-11-18', '2026-11-21'] });
  });

  it('never uses a found day for a student who is not certain', () => {
    expect(planEntry(sampleCard(), at('2026-12-30', 151, '-89-8', { foundDate: '2026-11-18', strict: true })).kind).toBe('review');
  });

  it('keeps KSIS grades on an older packet that was already filled in', () => {
    expect(planEntry(sampleCard(), at('2026-12-30', 131, '99---', { foundDate: '2026-11-20' })).kind).toBe('already_entered');
  });
});

describe('planEntry', () => {
  it('writes only grades when the sheet agrees with the KSIS plan', () => {
    expect(planEntry(sampleCard(), at('2026-11-17', 146, '-89-8'))).toEqual({
      kind: 'write',
      row: 0,
      date: '2026-11-17',
      level: 'C',
      from: 146,
      to: 150,
      cells: [
        { col: 6, value: '***' },
        { col: 7, value: '80' },
        { col: 8, value: '90' },
        { col: 9, value: '***' },
        { col: 10, value: '80' },
      ],
      warnings: [],
    });
  });

  it('expands a straight line to the rest of the packet', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '8-~'));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['80', '***', '***', '***', '***']);
    const all = planEntry(sampleCard(), at('2026-11-17', 146, '100'));
    expect(all.kind === 'write' && all.cells.length).toBe(5);
  });

  it('holds a straight line that would cover nothing, or two lines', () => {
    expect(planEntry(sampleCard(), at('2026-11-17', 146, '98989~')).kind).toBe('review');
    expect(planEntry(sampleCard(), at('2026-11-17', 146, '~8~')).kind).toBe('review');
  });

  it('puts a homework packet graded in class on the day KSIS planned it', () => {
    const plan = planEntry(sampleCard(), at('2026-11-20', 151, '-----'));
    expect(plan.kind === 'write' && plan.row).toBe(1);
    if (plan.kind === 'write') expect(plan.warnings[0]).toMatch(/planned for 11\/18/);
  });

  it('puts the exact packet on its planned day even far from the sheet date, when its boxes are empty', () => {
    const plan = planEntry(sampleCard(), at('2026-12-20', 146, '-----'));
    expect(plan.kind === 'write' && plan.date).toBe('2026-11-17');
    expect(plan.kind === 'write' && plan.warnings.join(' ')).toMatch(/exact packet/);
    const fixed = planEntry(sampleCard(), at('2026-12-20', 146, '-----', { targetDate: '2026-11-17' }));
    expect(fixed.kind === 'write' && fixed.row).toBe(0);
  });

  it('fixes a dropped hundreds digit when exactly one nearby packet fits (C 46 for C 146)', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 46, '-----'));
    expect(plan.kind === 'write' && plan.date).toBe('2026-11-17');
    expect(plan.kind === 'write' && plan.warnings.join(' ')).toMatch(/read as C46/);
  });

  it('fixes a misread level letter only within a week and only when one packet has that sheet', () => {
    const near = planEntry(sampleCard(), { classDate: '2026-11-17', levelSheets: [{ level: 'B', sheet: 151 }], marks: parseMarks('-----') });
    expect(near.kind === 'write' && near.date).toBe('2026-11-18');
    const far = planEntry(sampleCard(), { classDate: '2026-12-10', levelSheets: [{ level: 'B', sheet: 151 }], marks: parseMarks('-----') });
    expect(far.kind).toBe('review');
  });

  it('puts a second packet of the day (working ahead) on the row KSIS planned it for', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 151, '-----'));
    expect(plan.kind === 'write' && plan.row).toBe(1);
  });

  it('accepts a misread level only when the sheet number is exactly the day’s packet', () => {
    const misread = { classDate: '2026-11-17', levelSheets: [{ level: 'H', sheet: 146 }], marks: parseMarks('-----'), strict: true, trustSheetNumber: true };
    expect(planEntry(sampleCard(), misread).kind).toBe('write');
    expect(planEntry(sampleCard(), { ...misread, trustSheetNumber: false }).kind).toBe('review');
    expect(planEntry(sampleCard(), { ...misread, levelSheets: [{ level: 'B', sheet: 21 }] }).kind).toBe('review'); // practice packet
  });

  it('enters fewer sheets than planned — counts vary by student', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '-9'));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.col)).toEqual([6, 7]);
    if (plan.kind === 'write') expect(plan.warnings.join()).toMatch(/2 of 5 sheets marked/);
  });

  it('starts partway through a packet at the written sheet', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 148, '-9-'));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.col)).toEqual([8, 9, 10]);
  });

  it('puts a repeated packet on its next planned row', () => {
    const card = [...sampleCard(), { row: 4, date: '2026-11-24', ch: 'C', level: 'C', from: 146, to: 150, scores: Array<string | null>(10).fill(null) }];
    const second = planEntry(card, at('2026-11-24', 146, '-----', { usedDates: [] }));
    expect(second.kind === 'write' && second.row).toBe(4);
    const notTheFirst = planEntry(card, at('2026-11-17', 146, '-----', { usedDates: ['2026-11-17'] }));
    expect(notTheFirst.kind === 'write' && notTheFirst.row).toBe(4);
  });

  it('carries sheets beyond the packet on to the next planned packet', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '------'));
    expect(plan.kind).toBe('write');
    if (plan.kind === 'write') {
      expect(plan.cells).toHaveLength(5);
      expect(plan.remainder?.marks).toBe('-');
      expect(plan.remainder?.levelSheet).toMatch(/151$/);
    }
  });

  it('never overwrites a different grade — KSIS wins — and recognises one already there', () => {
    const kept = planEntry(sampleCard(), at('2026-11-20', 131, '-----'));
    expect(kept.kind).toBe('already_entered');
    if (kept.kind === 'already_entered') expect(kept.warnings[0]).toMatch(/KSIS kept its grade/);
    expect(planEntry(sampleCard(), at('2026-11-20', 131, '99---')).kind).toBe('already_entered');
  });

  it('picks the reading of an ambiguous level-sheet that KSIS planned', () => {
    const card: CardRow[] = [{ row: 0, date: '2026-12-02', ch: 'C', level: 'DII', from: 1, to: 5, scores: Array(10).fill(null) }];
    const plan = planEntry(card, { classDate: '2026-12-02', levelSheets: parseLevelSheet('D11 1a', 'R'), marks: parseMarks('6-77-') });
    expect(plan.kind).toBe('write');
  });

  it('asks for review when KSIS has no row for the date', () => {
    const card = sampleCard().slice(0, 1);
    expect(planEntry(card, at('2026-12-02', 999, '-----')).kind).toBe('review');
  });
});

// ─── Logic gates added after measuring 219 real rows ────────────────────────────

import { repairLevelSheet, splitRange } from '@/lib/timesheets/notation';
import { alignReadings } from '@/lib/timesheets/align';

describe('level-sheet repair (only ever confirmed against the KSIS plan)', () => {
  it('reads a written range as its first sheet', () => {
    expect(splitRange('H111-115')).toEqual({ start: 'H111', count: 5 });
    expect(splitRange('E81-5')).toEqual({ start: 'E81', count: 5 });
    expect(parseLevelSheet('K 71-75', 'M')).toEqual([{ level: 'K', sheet: 71 }]);
  });

  it('repairs a level letter read as a digit, or a missing Roman numeral, for the known level', () => {
    expect(repairLevelSheet('681a', 'M', 'G')).toEqual([{ level: 'G', sheet: 81 }]);
    expect(repairLevelSheet('D51', 'R', 'DI')).toEqual([{ level: 'DI', sheet: 51 }]);
    expect(repairLevelSheet('B/66', 'M', 'B')).toEqual([{ level: 'B', sheet: 166 }]);
    expect(repairLevelSheet('681a', 'M', 'C')).toEqual([]);
  });
});

describe('written sheet counts', () => {
  it('reads "~(5)" as five correct sheets, and checks the count against the marks', () => {
    expect(parseMarks('~(5)')).toEqual({ kind: 'sheets', tokens: ['run'], count: 5 });
    expect(parseMarks('-8-(3)')).toEqual({ kind: 'sheets', tokens: ['***', '80', '***'], count: 3 });
    expect(parseMarks('-8(3)').kind).toBe('unreadable');
  });

  it('fills exactly the written count for a line', () => {
    const three = planEntry(sampleCard(), at('2026-11-17', 146, '~(3)'));
    expect(three.kind === 'write' && three.cells.length).toBe(3);
    const six = planEntry(sampleCard(), at('2026-11-17', 146, '~(6)'));
    expect(six.kind === 'write' && six.remainder?.marks).toBe('-');
  });
});

describe('second reading', () => {
  it('takes the reading that completes the packet when the readings disagree on how many sheets (a missed dash)', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '--99', { marksAlts: [parseMarks('---99')] }));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['***', '***', '***', '90', '90']);
  });

  it('never lets the percentage reading contradict an ordinary one that fits', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '--89', { marksFallbacks: [percentReadings('--89')!] }));
    // Four sheets read one mark each, not "89%".
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['***', '***', '80', '90']);
  });

  it('uses the other reading when the first cannot be read', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '9?8', { marksAlts: [parseMarks('---99')] }));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['***', '***', '***', '90', '90']);
  });

  it('lets the KSIS packet choose between digit-per-sheet and percentage readings', () => {
    // "-97-79-" is 7 single marks or 5 sheets with percentages; the packet has 5.
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '-97-79-', { marksFallbacks: [percentReadings('-97-79-')!] }));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['***', '90', '***', '70', '***']);
  });

  it('uses the main reading when both readings fit with different grades, and notes it', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '-89-8', { marksAlts: [parseMarks('-99-8')] }));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['***', '80', '90', '***', '80']);
    expect(plan.kind === 'write' && plan.warnings.join(' ')).toMatch(/readings differed/);
  });

  it('pairs rows across readings even when one reader skipped a line', () => {
    const a = [{ line: 1, name: 'Nora', levelSheet: 'C146' }, { line: 2, name: 'Arun', levelSheet: 'B126' }];
    const b = [{ line: 2, name: 'Nora', levelSheet: 'C146' }, { line: 3, name: 'Arun', levelSheet: 'B126' }];
    expect(alignReadings(a, b).map((x) => x?.line)).toEqual([2, 3]);
  });

  it('drops "reader unsure" when an independent second reading agrees', () => {
    const second = f({ unclear: [] });
    expect(classifyRow(f({ unclear: ['marks'] }), roster, null, new Map(), second).status).toBe('ready');
  });
});

describe('KSIS-confirmed matching (strict)', () => {
  it('shortlists a misspelled name whose level fits, instead of holding it', () => {
    const c = classifyRow(f({ name: 'Marius', levelSheet: 'G11', marks: '-----' }), roster);
    expect(c.status).toBe('ready');
    expect(c.confirm).toBe('plan');
    expect(c.shortlist.map((e) => e.studentGuid)).toContain('dariusz');
  });

  it('sends a level KSIS does not list (practice packet or level-up) to the KSIS check', () => {
    const c = classifyRow(f({ name: 'Mina', levelSheet: 'B21', marks: '-----' }), roster);
    expect(c.confirm).toBe('plan');
    // As written (B 21), and the bare sheet number at the student's own level (A 21) in case the level was misread.
    expect(c.shortlist[0]?.levelSheets).toEqual([{ level: 'B', sheet: 21 }, { level: 'A', sheet: 21 }]);
  });

  it('confirms an uncertain student from the exact packet: within a week, or up to 30 days when it is the only one', () => {
    const strict = { strict: true };
    expect(planEntry(sampleCard(), at('2026-11-17', 146, '-----', strict)).kind).toBe('write');
    expect(planEntry(sampleCard(), at('2026-11-20', 146, '-----', strict)).kind).toBe('write'); // 3 days back
    expect(planEntry(sampleCard(), at('2026-11-17', 151, '-----', strict)).kind).toBe('write'); // 1 day ahead
    expect(planEntry(sampleCard(), at('2026-11-30', 146, '-----', strict)).kind).toBe('write'); // 13 days back, the only 146
    expect(planEntry(sampleCard(), at('2027-01-30', 146, '-----', strict)).kind).toBe('review'); // far beyond 30 days
    expect(planEntry(sampleCard(), at('2026-11-12', 148, '-----', strict)).kind).toBe('review'); // not the first sheet, not that day
  });

  it('skips a crossed-off name as already entered', () => {
    expect(classifyRow(f({ struckThrough: true }), roster).status).toBe('ignored');
  });
});

describe('part of a packet with correct sheets', () => {
  it('enters only the sheets marked, correct ones as ***', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '--9'));
    expect(plan.kind === 'write' && plan.cells).toEqual([
      { col: 6, value: '***' },
      { col: 7, value: '***' },
      { col: 8, value: '90' },
    ]);
  });

  it('keeps *** when the whole packet is marked', () => {
    const plan = planEntry(sampleCard(), at('2026-11-17', 146, '--9--'));
    expect(plan.kind === 'write' && plan.cells.map((c) => c.value)).toEqual(['***', '***', '90', '***', '***']);
  });
});

import { cleanComment, MAX_COMMENT, planExtras, sheetExtras } from '@/lib/timesheets/extras';

describe('time and comment from the sheet', () => {
  it('takes a clear time in minutes and the comment', () => {
    expect(sheetExtras({ time: '25', comment: '  did well today ' })).toEqual({ time: 25, comment: 'did well today', notes: [] });
    expect(sheetExtras({ time: '30 mins', comment: '' })).toEqual({ time: 30, comment: null, notes: [] });
  });

  it('skips a blank or dashed time without a note', () => {
    expect(sheetExtras({ time: '', comment: '' })).toEqual({ time: null, comment: null, notes: [] });
    expect(sheetExtras({ time: '-', comment: '' })).toEqual({ time: null, comment: null, notes: [] });
    expect(sheetExtras({ time: 'NT', comment: '' })).toEqual({ time: null, comment: null, notes: [] });
    expect(sheetExtras({ time: 'n/t', comment: '' })).toEqual({ time: null, comment: null, notes: [] });
  });

  it('does not write a time that is unclear, unreadable or disputed, and never holds the row for it', () => {
    const unclear = sheetExtras({ time: '25', comment: '', unclear: ['time'] });
    expect(unclear.time).toBeNull();
    expect(unclear.notes[0]).toMatch(/unclear/);
    expect(sheetExtras({ time: 'abt 20', comment: '' }).time).toBeNull();
    expect(sheetExtras({ time: '900', comment: '' }).time).toBeNull();
    expect(sheetExtras({ time: '0', comment: '' }).time).toBeNull();
    const disputed = sheetExtras({ time: '25', comment: '', second: { time: '35' } });
    expect(disputed.time).toBeNull();
    expect(disputed.notes[0]).toMatch(/differ/);
    expect(sheetExtras({ time: '25', comment: '', second: { time: '25' } }).time).toBe(25);
  });

  it('trusts a time the instructor typed over both readings', () => {
    expect(sheetExtras({ edited: '40', time: '25', comment: '', unclear: ['time'], second: { time: '35' } }).time).toBe(40);
  });

  it('cleans a comment for the grid: one line, no formula sign, capped', () => {
    expect(cleanComment('line one\nline two')).toBe('line one line two');
    expect(cleanComment('=SUM(A1)')).toBe('SUM(A1)');
    expect(cleanComment('   ')).toBeNull();
    const long = cleanComment('word '.repeat(60))!;
    expect(long.length).toBeLessThanOrEqual(MAX_COMMENT);
    expect(long.endsWith('...')).toBe(true);
  });
});

describe('planExtras (KSIS wins)', () => {
  const day = { date: '2026-12-02' };

  it('writes the time when KSIS shows 0 or nothing', () => {
    expect(planExtras({ ...day, time: 0 }, { time: 25, comment: null })).toEqual({ time: 25, warnings: [] });
    expect(planExtras({ ...day, time: null }, { time: 25, comment: null })).toEqual({ time: 25, warnings: [] });
    expect(planExtras({ ...day }, { time: 25, comment: null })).toEqual({ time: 25, warnings: [] });
  });

  it('keeps a different time already in KSIS, with a warning', () => {
    const p = planExtras({ ...day, time: 30 }, { time: 25, comment: null });
    expect(p.time).toBeUndefined();
    expect(p.warnings[0]).toMatch(/KSIS already had 30 min for 12\/2; kept KSIS's time/);
  });

  it('does nothing, quietly, when KSIS already has the same time and comment', () => {
    expect(planExtras({ ...day, time: 25, comment: 'tired' }, { time: 25, comment: 'tired' })).toEqual({ warnings: [] });
  });

  it('writes the comment only into an empty Comments cell, never appending', () => {
    expect(planExtras({ ...day, comment: null }, { time: null, comment: 'tired' })).toEqual({ comment: 'tired', warnings: [] });
    const p = planExtras({ ...day, comment: 'Parent called' }, { time: null, comment: 'tired' });
    expect(p.comment).toBeUndefined();
    expect(p.warnings[0]).toMatch(/already had a comment/);
  });

  it('has nothing to plan when the sheet has neither', () => {
    expect(planExtras({ ...day, time: 0, comment: null }, { time: null, comment: null })).toEqual({ warnings: [] });
  });
});
