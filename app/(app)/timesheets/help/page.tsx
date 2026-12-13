import Link from 'next/link';
import { requireInstructor } from '@/lib/auth/current-user';
import { Card, CardContent } from '@/components/ui/card';

export const dynamic = 'force-dynamic';

/**
 * The instructor's manual for Time sheets. Written for someone who runs a centre, not
 * someone who writes code: every step is a button in CenterLine or a click in KSIS.
 */
export default async function TimesheetsHelpPage() {
  await requireInstructor();
  return (
    <div className="mx-auto max-w-3xl space-y-6 pb-16">
      <div>
        <Link href="/timesheets" className="text-sm text-muted-foreground underline underline-offset-4">
          Time sheets
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Time sheets — user manual</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          How to turn the day&apos;s paper time sheets into grades in KSIS, what CenterLine does on its own, and what it
          leaves for you.
        </p>
      </div>

      <Toc />

      <Section id="overview" title="1. What this does">
        <p>
          At the end of the day you scan the assistants&apos; time sheets into one PDF and upload it. CenterLine reads
          every handwritten row, works out which KSIS student it is, and checks it against the packet KSIS planned for
          that student that day. Rows it is sure about are typed into the student&apos;s KSIS Score Card for you. Rows it
          is not sure about are shown to you with the reason; once you fix one, it goes in too.
        </p>
        <p>
          It enters three things on a day&apos;s row of the Score Card: the <strong>grades</strong> (the score boxes),
          the <strong>Time</strong> in minutes, and the assistant&apos;s <strong>Comments</strong> — each only into an
          empty box. It never changes levels, study plans, Report B or student records.
        </p>
        <p>Only the instructor account can see or use any of this. Assistants do not have the Time sheets tab.</p>
      </Section>

      <Section id="daily" title="2. Every day, step by step">
        <ol className="list-decimal space-y-2 pl-5">
          <li>
            <strong>Scan</strong> the day&apos;s time sheets into one PDF (any scanner or phone scanning app is fine).
          </li>
          <li>
            In CenterLine, open <strong>Time sheets</strong>, choose the PDF under <strong>Upload</strong>, and press{' '}
            <strong>Read sheets</strong>. Leave the date blank to use the date written on the sheets. Reading takes about
            a minute.
          </li>
          <li>
            You land on the scan&apos;s page. The four boxes at the top tell you how many rows were read, how many are
            going in automatically, how many need you, and how many students are not in KSIS.
          </li>
          <li>
            That&apos;s it: the grades go into KSIS by themselves. A separate KSIS window opens while it works — leave it
            alone. The first time (or if KSIS has signed you out), <strong>sign in to KSIS in that window</strong>; it then
            stays signed in, for both centres. If KSIS is on the other centre, the window switches it to this one by itself
            (Tools → Change Center Database). CenterLine never sees or stores your KSIS password.
          </li>
          <li>
            Watch the KSIS box on the page: each student appears as their grades go in. Work through{' '}
            <strong>Needs you</strong> (see section 4) — each row you fix goes into KSIS within seconds.
          </li>
        </ol>
        <Tip>
          <strong>Two centres in one scan.</strong> If your login has both centres (you choose one when you sign in, and
          <strong>Switch centre</strong> at the top changes it), you can scan both centres&apos; sheets into one PDF and upload it from either centre.
          Write the centre&apos;s name at the top of every sheet — “Mason West”, “North”, “Liberty North” are all fine.
          Each page goes to the centre named on it, is matched against that centre&apos;s KSIS students, and is entered
          by that centre&apos;s own KSIS session (one centre after the other). The scan&apos;s page tells you which pages
          went to the other centre; press <strong>Switch centre</strong> at the top to see them. A page with no readable centre name
          stays at the centre you uploaded from, and its rows wait under <strong>Needs you</strong> marked{' '}
          <em>Centre not clear</em>.
        </Tip>
      </Section>

      <Section id="what-happens" title="3. What CenterLine decides on its own">
        <p>For each row it asks, in order:</p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>
            <strong>Who is it?</strong> The first name, subject and level together. An Arun on B126 in Math is the Arun
            whose KSIS Math level is B. A name only goes in automatically if it is spelled closely <em>and</em> the
            level matches, or it is spelled exactly.
          </li>
          <li>
            <strong>Can every mark be read?</strong> Anything the reader was unsure of goes to you.
          </li>
          <li>
            <strong>Does KSIS agree?</strong> The level-sheet on paper must be the packet KSIS planned for that day (for
            example C 146–150 on 12/2). This is the main safety check: a misread sheet number will not match the plan,
            so it is not entered.
          </li>
          <li>
            <strong>Is the box empty?</strong> A grade already in KSIS is never overwritten.
          </li>
        </ol>
        <p>
          With the grades, the sheet&apos;s <strong>Time</strong> and <strong>Comments</strong> go on the same day&apos;s
          row, but only into empty boxes (KSIS shows an empty Time as 0). A time KSIS already has stays as it is, and the
          row notes the difference; an existing KSIS comment is never added to or replaced. A time that could not be read
          clearly is simply left out. Time and comments never hold a row back: if either causes any trouble, the grades
          go in without them and the row says why.
        </p>
        <p>
          The sheet&apos;s comment also helps with held rows. When a row is held and the assistant wrote something like
          “did the 12/1 packet”, “practice packet” or “this is Omar”, CenterLine reads it once, as if you had written it
          as a note (section 4), and the row is checked again. Comments about anything else (“great focus today”) change
          nothing. Each row&apos;s History shows what was read and done.
        </p>
        <p>
          A student doing <strong>more than one packet</strong> in a day is fine, and so is a{' '}
          <strong>homework packet graded in class</strong>: each packet goes on the row KSIS planned it for, as long as
          that day is within three weeks of the sheet and its boxes are empty. Only the exact same packet written twice
          is held for you.
        </p>
        <p>To keep mistakes out while letting more go in on its own, CenterLine uses three cross-checks:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Two readings.</strong> Every page is read twice, by two different AI models. Where they agree the row
            goes ahead; where they disagree, the reading that fits the packet KSIS planned is used, and if both fit with
            different grades the row comes to you.
          </li>
          <li>
            <strong>KSIS confirms the student.</strong> A misspelled name (“Marius” for Dariusz) becomes a short list of students
            whose name is close and whose level fits. CenterLine opens each one&apos;s Score Card and enters the row only
            if exactly one of them has exactly that packet planned that week. Otherwise it comes to you. The same check
            catches practice packets: a level KSIS has not planned is never entered.
          </li>
          <li>
            <strong>Spellings are learned.</strong> Once KSIS or you have confirmed who “Marius” is, that spelling matches
            on its own next time.
          </li>
        </ul>
      </Section>

      <Section id="needs-you" title="4. Rows that need you">
        <p>
          Each row says why it was held. The quickest fix is to <strong>write a note</strong> in the box under the row —
          for example “This is Omar, marks are --9--”, “he did the 12/1 packet” or “practice packet” — and press{' '}
          <strong>Apply note</strong>. CenterLine works out what you mean, makes the change, and checks the row again;
          if it passes, it goes into KSIS. You can also press <strong>Fix</strong> to change the fields yourself, or{' '}
          <strong>Ignore</strong>. Open the scan from the top of the page to look at the handwriting.
        </p>
        <p>
          <strong>Needs you</strong> (students in KSIS whose row has a problem) and <strong>Not in KSIS</strong>{' '}
          (students who are not KSIS students — nothing to do) are always kept separate, on the page and in their own
          downloads.
        </p>
        <Table
          rows={[
            ['“…is not an exact match — is it Dariusz?”', 'The name is misspelled. Pick the right student under Fix. CenterLine remembers the spelling, so next time it matches by itself.'],
            ['“Arun could be Arun Rao or Arun Mehta”', 'Two students share the name and the level did not settle it. Pick the right one.'],
            ['“Level B is not Mina’s current KSIS level (A) — a practice or review packet?”', 'Usually a practice packet, which does not go into KSIS: press Ignore. If the student has really moved up, correct it in KSIS first.'],
            ['“…is planned for 11/2, more than three weeks from 12/2”', 'An old packet. Press “Enter on 11/2 instead” if that is right, or Ignore.'],
            ['“KSIS did not confirm any of …”', 'The name was close to these students but none has this packet planned that week. Usually someone not in KSIS, or a practice packet: pick the student under Fix, or Ignore.'],
            ['“The two readings of the marks disagree”', 'Look at the paper and type the marks under Fix.'],
            ['“The two readings of the marks disagree”', 'The two readers counted the sheets differently — usually a faint dash. Look at the paper and write the marks in a note.'],
            ['“The reader was unsure of the scores”', 'Check the paper and retype the marks, even if they look right, then Save.'],
            ['“The KSIS score card does not show 12/2”', 'CenterLine widens the Score Card’s date range by itself (up to two months). If it still cannot see the day, the sheet is too old — enter it by hand.'],

          ]}
        />
      </Section>

      <Section id="not-in-ksis" title="5. Students who are not in KSIS">
        <p>
          A name with no student in KSIS (a trial student, someone not yet enrolled, or a name too garbled to match)
          goes to <strong>Not in KSIS</strong>. It is never entered anywhere. You can see every such row on the{' '}
          <Link href="/timesheets/unmatched" className="underline underline-offset-4">
            Not in KSIS
          </Link>{' '}
          page.
        </p>
        <p>
          <strong>Download rows that need you (CSV)</strong> on a scan&apos;s page, or the download on Not in KSIS,
          gives you a spreadsheet of everything CenterLine could not place — not in KSIS, and waiting for review — with
          the reason for each. If one of them is a real student whose name was badly spelled, pick them under Fix and
          the row joins the others.
        </p>
        <p>
          Each KSIS session also re-reads the KSIS student list first, so a student you enroll later is matched
          automatically.
        </p>
        <p>The Not in KSIS page also holds three lists you can edit at any time:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Students who are not in KSIS</strong> — their rows are never entered.
          </li>
          <li>
            <strong>Students in the other centre&apos;s KSIS</strong> — a student enrolled at the other centre who
            sometimes works here. Their rows move to the other centre&apos;s time sheets and are entered into its KSIS.
          </li>
          <li>
            <strong>Nicknames</strong> — <code>Liam = William</code> means a sheet that says Liam is the KSIS student
            William.
          </li>
        </ul>
      </Section>

      <Section id="helper" title="5b. Running KSIS from another computer (Mac or Windows)">
        <p>
          On the CenterLine website, scans are read on the website itself. The KSIS window needs a real computer, so a
          small <strong>KSIS helper</strong> runs on the centre computer: whenever the website asks for grades to be
          entered, the helper opens KSIS there and enters them. Install it once:
        </p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>
            Install <strong>Node.js (LTS)</strong> from nodejs.org.
          </li>
          <li>
            Download CenterLine from GitHub —{' '}
            <a href="https://github.com/SamarthKhandelwal-create/CenterLine/archive/refs/heads/main.zip" className="underline underline-offset-4">
              download the ZIP
            </a>{' '}
            (or open{' '}
            <a href="https://github.com/SamarthKhandelwal-create/CenterLine" className="underline underline-offset-4">
              the CenterLine repository
            </a>{' '}
            and choose Code → Download ZIP) — and unzip it somewhere permanent that OneDrive or iCloud does not sync, such as a CenterLine folder in your user folder (C:\Users\you\CenterLine). Syncing makes installing very slow.
          </li>
          <li>
            <strong>Windows:</strong> open the folder, then <code>scripts\helper</code>, and double-click{' '}
            <code>install-windows.cmd</code>. <strong>Mac:</strong> run <code>bash scripts/helper/install-mac.sh</code>.
          </li>
          <li>
            When it asks, paste the CenterLine address and the <strong>KSIS helper secret</strong> (the{' '}
            <code>KSIS_BOT_SECRET</code> setting of the website).
          </li>
          <li>
            The installer puts a <strong>CenterLine KSIS helper</strong> shortcut on the Desktop and starts the helper.
            After the computer restarts, double-click that shortcut to start it again (it does nothing if it is already
            running).
          </li>
          <li>The first time KSIS opens, sign in there once. It remembers you after that.</li>
        </ol>
        <p>
          The computer has to be on and awake for grades to go in. If nobody picks a session up, the KSIS box says so
          after about a minute.
        </p>
      </Section>

      <Section id="writing" title="6. How the sheets should be written">
        <p>CenterLine reads the sheets the way your assistants already write them:</p>
        <Table
          rows={[
            ['-', 'One short dash: one sheet, all correct'],
            ['—— (a long straight line)', 'All the sheets it is drawn through were correct — for example “8 - 6 ———” is 80, correct, 60s, then the rest of the packet correct'],
            ['9, 8, 7', 'One sheet at 90%, 80%, 70% (one digit per sheet)'],
            ['6 or lower', 'One sheet at 69% or below (KSIS has one button for this)'],
            ['90, 99, 86 (on its own)', 'One sheet’s percentage: 99 and 90 → 90%, 86 → 80%'],
            ['100', 'The whole packet correct'],
          ]}
        />
        <p>Things that cause rows to be held, which assistants can avoid:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>No level, only the sheet number (“5a”) — it still works, but writing “DII 5a” is safer.</li>
          <li>Always write the full sheet number: 2A161 and 2A16 are different worksheets.</li>
          <li>The subject (M/R) left blank.</li>
          <li>Several students on one line, or a name written in the level column.</li>
          <li>When both centres&apos; sheets go in one scan: no centre name at the top of the sheet.</li>
        </ul>
        <p>
          Crossing off a student&apos;s name means it is already in KSIS: CenterLine skips those rows. Packets of any
          length, starting anywhere in a packet, are fine, and so is the same packet repeated on different days. When
          KSIS already holds a different grade, KSIS wins and nothing is changed.
        </p>
        <p>
          The Time column (minutes, such as 25) and the Comments column are entered into KSIS too, as described in section
          3. The Oral Reading column is ignored.
        </p>
      </Section>

      <Section id="undo" title="7. Fixing mistakes: history, revert and undo">
        <p>
          Every row keeps a full history, like a log of versions: what was read, every change you made, and what was
          entered into KSIS, with who did it and when. Press <strong>History</strong> on any row to see it.
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Revert to this</strong> puts a row back exactly as it was at that version. The revert is itself added
            to the history, so nothing is ever lost.
          </li>
          <li>
            <strong>Undo in KSIS</strong> (on an entered row) takes those grades back out of KSIS. It happens the next
            time you press Enter into KSIS. The bot clears only the boxes it filled, and only if nobody has changed them
            since — the grades, and the time and comment it typed if KSIS still shows them as it left them. The row then comes back to Needs you so you can correct it or ignore it.
          </li>
          <li>
            <strong>Remembered spellings</strong> on the main Time sheets page lists every spelling CenterLine has
            learned from you. Remove any that are wrong.
          </li>
        </ul>
        <Tip>
          If an undo says it did not complete, KSIS either changed since or would have cleared more than the bot&apos;s
          own grades — so it saved nothing. Remove those grades by hand in the Score Card.
        </Tip>
      </Section>

      <Section id="safety" title="8. What protects KSIS">
        <ul className="list-disc space-y-1 pl-5">
          <li>You sign in to KSIS yourself, in the bot&apos;s own window. CenterLine never sees or stores the password; the window only keeps KSIS&apos;s own sign-in.</li>
          <li>Only one day&apos;s grade boxes, Time and Comments are ever changed, and only when empty. If anything else on the Score Card would change, the bot leaves the page without saving.</li>
          <li>Every KSIS request that would change something is blocked, except the single Save for that student.</li>
          <li>Before touching a Score Card it saves a full copy of it. After saving, it reopens the card and checks that only the planned grades changed.</li>
          <li>At the first surprise of any kind the whole session stops for safety and nothing else is touched. The KSIS box says what happened.</li>
          <li>It never uses Clear All Forward, Validate, Submit or Report B, and never changes the reporting month.</li>
        </ul>
      </Section>

      <Section id="trouble" title="9. Troubleshooting">
        <Table
          rows={[
            ['The KSIS window did not open', 'The centre computer must be on, awake and running the KSIS helper (section 5b). Then press Enter into KSIS again.'],
            ['“Stopped for safety”', 'Read the message in the KSIS box. Look at that student’s Score Card in KSIS. Nothing after that student was touched. Start a new session when ready.'],
            ['“The KSIS window stopped responding”', 'The window was closed or the computer went to sleep. Start a new session; nothing is lost.'],
            ['Everything says “check the reporting month”', 'KSIS is set to a different month from the sheets. Change the reporting month in KSIS.'],
            ['A student is always “Not in KSIS”', 'Check the spelling in KSIS. If they are enrolled under a different name, pick them once under Fix.'],
            ['Reading failed for a page', 'Upload the scan again; if one page is very faint, rescan it.'],
            ['Rows say “Centre not clear”', 'The top of that page did not clearly name one of your centres. If the page is this centre’s, use Fix to confirm each student. If it is the other centre’s, press Ignore on its rows, write the centre name at the top, and upload that page again.'],
            ['A time or comment is not in KSIS', 'Open the row’s History: it says why (KSIS already had one, or the time was not clear). Type it in KSIS by hand if needed.'],
            ['Sessions keep stopping straight away', 'Something on the centre computer is broken; the helper’s window says so. Run the installer again (section 5b), then double-click the Desktop shortcut.'],
          ]}
        />
      </Section>
    </div>
  );
}

function Toc() {
  const items = [
    ['overview', 'What this does'],
    ['daily', 'Every day, step by step'],
    ['what-happens', 'What CenterLine decides on its own'],
    ['needs-you', 'Rows that need you'],
    ['not-in-ksis', 'Students who are not in KSIS'],
    ['writing', 'How the sheets should be written'],
    ['undo', 'Fixing mistakes: history, revert and undo'],
    ['safety', 'What protects KSIS'],
    ['trouble', 'Troubleshooting'],
  ];
  return (
    <Card>
      <CardContent className="pt-6">
        <ol className="grid gap-1 text-sm sm:grid-cols-2">
          {items.map(([id, label], i) => (
            <li key={id}>
              <a href={`#${id}`} className="underline underline-offset-4">
                {i + 1}. {label}
              </a>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20 space-y-3 text-sm leading-relaxed">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Tip({ children }: { children: React.ReactNode }) {
  return <p className="rounded-md border border-sky-200 bg-sky-50 p-3">{children}</p>;
}

function Table({ rows }: { rows: [string, string][] }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-sm">
        <tbody className="divide-y">
          {rows.map(([a, b]) => (
            <tr key={a}>
              <td className="w-2/5 bg-muted/40 p-2 align-top font-medium">{a}</td>
              <td className="p-2 align-top">{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
