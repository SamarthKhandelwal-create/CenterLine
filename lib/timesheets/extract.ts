import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod/v4';

/**
 * Reads a scanned time sheet with Claude. Transcription only: the model is asked to
 * copy what is written, mark what it is unsure of, and decide nothing. Every judgement
 * — who the student is, whether the sheets match KSIS — is made by code afterwards,
 * where it can be tested and explained.
 *
 * Cost: one request per page, low effort, no retries of whole documents. The model is
 * TIMESHEET_MODEL (default Claude Opus 5.5); Claude Haiku 5.5 is ~40x cheaper and worth
 * trying on a sample of real sheets before switching.
 */

const Row = z.object({
  line: z.number().int().describe('1-based line number of this row on the printed grid'),
  name: z.string().describe('Student Name exactly as written'),
  subject: z.enum(['M', 'R', '']).describe('Sub column: M (math) or R (reading); "" if blank/unreadable'),
  levelSheet: z.string().describe('Level-Sheet# exactly as written, e.g. "2A146a", "DI 81a". If something is crossed out, the replacement'),
  levelSheetCorrected: z.boolean().describe('true if the Level-Sheet# was crossed out or written over'),
  time: z.string().describe('Time (mins) exactly as written, "" if blank, "-" if a dash'),
  marks: z.string().describe('Score (# of sheets), in order, no spaces: "-" for each short separate dash, "~" for each long straight line drawn through several sheets, digits exactly as written. "100" if 100 is written.'),
  marksIsSingleLine: z.boolean().describe('true only if the whole score box is one single long line and nothing else'),
  comment: z.string().describe('Comments column, "" if empty'),
  nameStruckThrough: z.boolean().describe('true if the student name has been crossed or struck through with a line'),
  unclear: z.array(z.enum(['name', 'subject', 'levelSheet', 'time', 'marks'])).describe('Fields you could not read with confidence'),
});

const Page = z.object({
  centreName: z.string().describe('The centre name printed or written at the top of the page (e.g. "Mason West", "Liberty Twp North"), exactly as written; "" if there is none'),
  assistantName: z.string().describe('"" if blank'),
  dateWritten: z.string().describe('Date field exactly as written, "" if blank'),
  rows: z.array(Row),
});

export type ExtractedRow = z.infer<typeof Row>;
export type ExtractedPage = z.infer<typeof Page>;
export type Usage = { inputTokens: number; outputTokens: number };

const INSTRUCTIONS = `This is one page of a handwritten Kumon centre time sheet. Transcribe every filled row of the grid.

Copy exactly what is written; do not correct, complete or infer anything.
- Ignore the "Oral Reading" column entirely.
- Score marks: a short separate dash is one correct sheet and each digit is one sheet's score, so "--89" is four sheets. A long straight line drawn through several sheets means "all of these correct" — write it as one "~" (e.g. "8-6~"). Count short dashes carefully and do not merge separate dashes into a line. If the box holds nothing but one long line, set marksIsSingleLine.
- Copy two- and three-digit numbers exactly as written ("90", "99", "100"); do not split or interpret them.
- Level-Sheet#: a Roman numeral I may be written as 1 or l (e.g. "D11 1a" is level DII). Copy it as written; do not convert.
- If a value is crossed out and rewritten, give the rewritten value and set levelSheetCorrected for that field.
- List in "unclear" any field you are not confident about. It is far better to flag a field than to guess it.
- If a student's name is crossed or struck through, still transcribe the row and set nameStruckThrough (give the name if you can still read it).
- Skip rows that are completely empty.
- At the top of the page the centre's name may be printed or handwritten (e.g. "Mason West", "North"). Copy it into centreName exactly as written; "" if there is none. Do not guess it from anything else.`;

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  client ??= new Anthropic();
  return client;
}

export function timesheetModel(): string {
  return process.env.TIMESHEET_MODEL || 'claude-opus-5-5';
}

/**
 * The second, independent reading. A cheaper model is enough: it is only compared with
 * the first, and the KSIS plan settles any disagreement. "off" turns it off.
 */
export function timesheetCheckModel(): string | null {
  const m = process.env.TIMESHEET_CHECK_MODEL ?? 'claude-sonnet-5-5';
  return m === 'off' || m === timesheetModel() ? null : m;
}

/** Splits a PDF into one single-page PDF per page, so each page is its own request. */
export async function splitPdf(pdf: Uint8Array): Promise<Uint8Array[]> {
  const src = await PDFDocument.load(pdf, { ignoreEncryption: true });
  const pages: Uint8Array[] = [];
  for (const i of src.getPageIndices()) {
    const one = await PDFDocument.create();
    const [page] = await one.copyPages(src, [i]);
    one.addPage(page);
    pages.push(await one.save());
  }
  return pages;
}

/**
 * `hints`: corrections the instructor has made to earlier readings at this centre
 * (lib/timesheets/service.ts → readingHints). Shown to the reader so the same misread
 * is less likely next time: the system learns from each fix.
 */
export async function extractPage(pagePdf: Uint8Array, model: string = timesheetModel(), hints = ''): Promise<{ page: ExtractedPage; usage: Usage }> {
  // Server-side refusal fallback where the model supports it (not Haiku).
  const fallback = /opus-5-5|sonnet-5-5|fable/.test(model)
    ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
    : {};

  const response = await anthropic().beta.messages.parse({
    model,
    max_tokens: 16000,
    output_config: { effort: 'low', format: betaZodOutputFormat(Page) },
    ...fallback,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: Buffer.from(pagePdf).toString('base64'),
            },
          },
          { type: 'text', text: hints ? `${INSTRUCTIONS}\n\nThe instructor corrected these earlier readings from this centre's sheets. Watch for the same handwriting habits; still write what is on the page:\n${hints}` : INSTRUCTIONS },
        ],
      },
    ],
  });

  if (response.stop_reason === 'refusal') throw new Error('The model declined to read this page.');
  if (response.stop_reason === 'max_tokens') throw new Error('The page had more rows than one response could hold.');
  if (!response.parsed_output) throw new Error('The model did not return a readable transcription.');

  return {
    page: response.parsed_output,
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    },
  };
}
