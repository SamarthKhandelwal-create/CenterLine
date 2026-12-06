import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod/v4';
import type { RosterStudent } from './match';

/**
 * The instructor's note on a row ("this is Omar, marks are --9--", "practice packet,
 * skip it", "he did the 12/1 packet") turned into the edit it describes. Claude only
 * proposes field values; every one is then checked by the same code as a manual fix,
 * and a row still goes into KSIS only if the KSIS check agrees.
 */

const Decision = z.object({
  action: z.enum(['apply', 'ignore', 'not_in_ksis', 'unclear']).describe(
    'apply: change the fields below. ignore: do not enter this row (e.g. practice packet, already entered). not_in_ksis: the student is not a KSIS student. unclear: the note does not say what to do.',
  ),
  studentName: z.string().describe('Exact name from the KSIS student list if the note says who the student is, else ""'),
  subject: z.enum(['M', 'R', '']).describe('If the note gives the subject, else ""'),
  levelSheet: z.string().describe('Corrected level and sheet, e.g. "2A161", if the note gives one, else ""'),
  marks: z.string().describe('Corrected marks in the sheet notation ("-" correct sheet, "~" a line through several, digits per sheet, "90" a one-sheet percentage), else ""'),
  allCorrect: z.enum(['yes', 'no', '']).describe('"yes" if the note says every sheet was correct, else ""'),
  enterOnDate: z.string().describe('YYYY-MM-DD if the note says which day the packet belongs to, else ""'),
  explanation: z.string().describe('One short sentence for the instructor saying what will be done'),
});
export type NoteDecision = z.infer<typeof Decision>;

let client: Anthropic | null = null;

export function assistModel(): string {
  return process.env.TIMESHEET_ASSIST_MODEL || 'claude-sonnet-5-5';
}

export async function interpretNote(args: {
  note: string;
  row: { writtenName: string; subject: string; levelSheet: string; marks: string; sheetDate: string; issues: string[] };
  roster: RosterStudent[];
}): Promise<NoteDecision> {
  client ??= new Anthropic();
  const model = assistModel();
  const students = args.roster
    .map((s) => `${s.name} — ${s.subjects.map((x) => `${x.subject === 'M' ? 'Math' : 'Reading'} ${x.level}`).join(', ')}`)
    .sort()
    .join('\n');
  const fallback = /opus-5-5|sonnet-5-5|fable/.test(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {};

  const res = await client.beta.messages.parse({
    model,
    max_tokens: 2000,
    output_config: { effort: 'low', format: betaZodOutputFormat(Decision) },
    ...fallback,
    system:
      'You turn a Kumon instructor\'s note about one handwritten time-sheet row into field corrections. Use only what the note says; leave every other field as "". A student name must be copied exactly from the KSIS student list, or left "". The sheet date is in the year of the row.',
    messages: [
      {
        role: 'user',
        content: `KSIS students:\n${students}\n\nThe row as read from the sheet (date ${args.row.sheetDate}):\nname "${args.row.writtenName}", subject "${args.row.subject}", level-sheet "${args.row.levelSheet}", marks "${args.row.marks}"\nWhy it was held: ${args.row.issues.join('; ') || '—'}\n\nInstructor's note:\n${args.note}`,
      },
    ],
  });
  if (res.stop_reason === 'refusal' || !res.parsed_output) throw new Error('The note could not be read. Use Fix instead.');
  return res.parsed_output;
}
