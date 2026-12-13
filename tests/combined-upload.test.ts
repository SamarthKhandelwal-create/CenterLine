import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import type { ExtractedPage, ExtractedRow } from '@/lib/timesheets/extract';
import { createTestDb, makeCentre, makeUser, type TestDb } from './helpers/db';

/**
 * A combined scan, end to end through processUpload, with the reading step replaced by
 * fixed pages. Each fake page is a one-byte "PDF" holding its index, so the stub reader
 * knows which page it was given.
 */
const h = vi.hoisted(() => ({ db: null as unknown, pages: [] as ExtractedPage[] }));

vi.mock('@/db', () => ({
  get db() {
    return h.db;
  },
}));
vi.mock('@/lib/timesheets/pdf-store', () => ({ readPdf: () => Buffer.from('%PDF-') }));
vi.mock('@/lib/timesheets/extract', () => ({
  timesheetModel: () => 'test-model',
  timesheetCheckModel: () => null,
  splitPdf: async () => h.pages.map((_, i) => new Uint8Array([i])),
  extractPage: async (pdf: Uint8Array) => ({ page: h.pages[pdf[0]!]!, usage: { inputTokens: 1, outputTokens: 1 } }),
}));

// Imported after the mocks, so the service talks to the test database.
const { processUpload, editRow, recheckWaiting } = await import('@/lib/timesheets/service');

let db: TestDb;
let cleanup: () => Promise<void>;
let north: Awaited<ReturnType<typeof makeCentre>>;
let mason: Awaited<ReturnType<typeof makeCentre>>;
let owner: Awaited<ReturnType<typeof makeUser>>;

function row(line: number, name: string, subject: 'M' | 'R', levelSheet: string): ExtractedRow {
  return {
    line,
    name,
    subject,
    levelSheet,
    levelSheetCorrected: false,
    time: '20',
    marks: '-----',
    marksIsSingleLine: false,
    comment: '',
    nameStruckThrough: false,
    unclear: [],
  };
}

function page(centreName: string, rows: ExtractedRow[]): ExtractedPage {
  return { centreName, assistantName: '', dateWritten: '12/3', rows };
}

async function newUpload(centreId: string, fileName: string) {
  const [u] = await db
    .insert(schema.timesheetUpload)
    .values({ centreId, uploadedBy: owner.id, fileName, pdf: 'inline', classDate: '2026-12-03', model: 'test-model' })
    .returning();
  return u!;
}

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  h.db = db;
  north = await makeCentre(db, { name: 'Kumon of Liberty Township - North' });
  mason = await makeCentre(db, { name: 'Kumon of Mason West' });
  owner = await makeUser(db, north.id, { email: 'owner@example.com' });
  await db.insert(schema.ksisStudent).values([
    {
      centreId: north.id,
      studentGuid: 'g-arun',
      studentId: '1',
      name: 'Patel Arun',
      subjects: [{ subject: 'M', classId: 'c-arun', level: 'B', currentNo: 120 }],
    },
    {
      centreId: mason.id,
      studentGuid: 'g-nora',
      studentId: '2',
      name: 'Lindqvist Nora',
      subjects: [{ subject: 'R', classId: 'c-nora', level: 'C', currentNo: 40 }],
    },
  ]);
});

afterAll(async () => {
  await cleanup();
});

describe('one scan with both centres’ sheets', () => {
  const both = () => [
    { id: north.id, name: north.name },
    { id: mason.id, name: mason.name },
  ];

  it('sends each page to the centre named at its top', async () => {
    h.pages = [
      page('North', [row(1, 'Arun', 'M', 'B126a')]),
      page('Mason West', [row(1, 'Nora', 'R', 'C46a')]),
      page('', [row(1, 'Arun', 'M', 'B131a')]),
    ];
    const upload = await newUpload(north.id, 'combined.pdf');
    const { routed } = await processUpload(upload.id, { centres: both() });

    const rows = await db.select().from(schema.timesheetRow);
    const p1 = rows.find((r) => r.uploadId === upload.id && r.page === 1)!;
    const p3 = rows.find((r) => r.uploadId === upload.id && r.page === 3)!;
    const p2 = rows.find((r) => r.page === 2)!;

    // Page 1 is North's and stays here, matched against North's KSIS students.
    expect(p1.centreId).toBe(north.id);
    expect(p1.studentGuid).toBe('g-arun');
    expect((p1.issues as string[]).some((i) => i.startsWith('Centre not clear'))).toBe(false);

    // Page 2 is Mason West's: filed under a scan at Mason West, matched to Mason's student.
    expect(p2.centreId).toBe(mason.id);
    expect(p2.studentGuid).toBe('g-nora');
    const [sibling] = await db.select().from(schema.timesheetUpload).where(eq(schema.timesheetUpload.id, p2.uploadId));
    expect(sibling!.centreId).toBe(mason.id);
    expect(sibling!.fileName).toBe(`From ${north.name} (${upload.id.slice(0, 8)}): combined.pdf`);
    expect(sibling!.pdf).toBe(upload.pdf);
    expect(routed).toEqual([{ centreId: mason.id, centreName: mason.name, uploadId: sibling!.id, pages: [2] }]);

    // Page 3 names no centre: kept at North, held for a person, with the reason.
    expect(p3.centreId).toBe(north.id);
    expect(p3.status).not.toBe('ready');
    expect((p3.issues as string[])[0]).toMatch(/^Centre not clear: no centre name was found/);
  });

  it('keeps the "centre not clear" hold through an automatic re-check, until a person fixes the row', async () => {
    const [held] = await db
      .select()
      .from(schema.timesheetRow)
      .where(and(eq(schema.timesheetRow.centreId, north.id), eq(schema.timesheetRow.page, 3)));
    await recheckWaiting(north.id);
    const [after] = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.id, held!.id));
    expect((after!.issues as string[])[0]).toMatch(/^Centre not clear/);
    expect(after!.status).not.toBe('ready');

    const fixed = await editRow(north.id, held!.id, { chosenGuid: 'g-arun' }, 'Owner');
    expect((fixed.issues as string[]).some((i) => i.startsWith('Centre not clear'))).toBe(false);
  });

  it('leaves someone with one centre exactly as before, whatever the header says', async () => {
    h.pages = [page('Mason West', [row(1, 'Arun', 'M', 'B126a')])];
    const upload = await newUpload(north.id, 'single.pdf');
    const { routed } = await processUpload(upload.id);
    expect(routed).toEqual([]);
    const rows = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.uploadId, upload.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.centreId).toBe(north.id);
    expect((rows[0]!.issues as string[]).some((i) => i.startsWith('Centre not clear'))).toBe(false);
  });

  it('never routes to a centre outside the list it was given', async () => {
    const anderson = await makeCentre(db, { name: 'Kumon of Anderson' });
    h.pages = [page('Anderson', [row(1, 'Arun', 'M', 'B126a')])];
    const upload = await newUpload(north.id, 'stray.pdf');
    await processUpload(upload.id, { centres: both() });
    const anywhereElse = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.centreId, anderson.id));
    expect(anywhereElse).toHaveLength(0);
    const [r] = await db.select().from(schema.timesheetRow).where(eq(schema.timesheetRow.uploadId, upload.id));
    expect(r!.centreId).toBe(north.id);
    expect((r!.issues as string[])[0]).toContain('the top of the page says "Anderson"');
  });
});
