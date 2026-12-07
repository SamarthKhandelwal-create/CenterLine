/**
 * The KSIS bot. Started by CenterLine when the instructor presses "Check against KSIS"
 * or "Enter into KSIS" on the Time sheets page — nobody runs this by hand. It opens its
 * own browser window with a saved profile (.ksis-profile on this computer), so once the
 * instructor has signed in to KSIS there, later sessions start signed in until KSIS
 * itself ends the session. CenterLine never sees or stores the KSIS password. Then it:
 *   1. reads the KSIS student list (read only) so name matching is current,
 *   2. works through every ready row, and every Undo the instructor asked for,
 *   3. keeps watching: rows the instructor finishes reviewing are entered as they
 *      become ready, until the window is closed, Stop is pressed, or 30 idle minutes.
 *
 * ─── What stops this from damaging KSIS ────────────────────────────────────────────
 * Grades only. The only cells it ever changes are the ten score cells of one day's
 *   row. Time, comments, levels, plans, Report B and student records are never edited:
 *   any other change on the card makes it leave without saving.
 * Check mode changes nothing at all.
 * Write firewall. Every KSIS request that is not a read is blocked, except during the
 *   one Save click, where at most one request to the score card service is let through.
 *   Anything that looks like a delete is always blocked.
 * Backup first. The whole card is saved to CenterLine and to .ksis-backups/ before it
 *   is touched; Undo works from that record.
 * Only empty cells. A score already in KSIS is never overwritten.
 * Check before saving: after clicking, the card must differ from the backup in exactly
 *   the planned cells with the planned values, or the page is left without saving.
 * Check after saving: the card is reopened from KSIS and compared again.
 * Circuit breaker: the first surprise ends the session and leaves every other row alone.
 * It never clicks Clear All Forward, Validate, Submit or anything in Report B, and
 *   never changes the reporting month. It uses Clear only to undo its own entry, and
 *   only with the same before/after checks.
 */
import '../db/load-env';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planEntry, normaliseScore, type CardRow, type EntryPlan } from '../lib/timesheets/plan';
import type { QueueItem, UndoItem } from '../lib/timesheets/service';

const KSIS = 'https://us.ksisstandard.kumon.com';
const APP = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.KSIS_BOT_SECRET ?? '';
const CENTRE = process.env.KSIS_CENTRE_ID ?? '';
const JOB = process.argv[2] ?? process.env.KSIS_JOB_ID ?? '';
const BACKUPS = join(process.cwd(), '.ksis-backups');
const CENTRE_NAME = process.env.KSIS_CENTRE_NAME ?? '';
/** The bot's own browser profile, one per centre: keeps KSIS's sign-in between sessions. Gitignored. */
const PROFILE = join(process.cwd(), '.ksis-profile', CENTRE || 'default');
/**
 * KSIS signs in with a session cookie, which a browser drops when it closes. Saving the
 * cookies here (on this computer only, in the gitignored profile folder) and putting
 * them back at the next start is what lets a later session begin signed in.
 */
/**
 * Shared by every centre: one KSIS account serves both, and the bot switches centre
 * itself, so a sign-in made for one centre's session carries over to the other's.
 */
const SIGN_IN_FILE = join(process.cwd(), '.ksis-profile', 'ksis-sign-in.json');
/** Where a centre kept its sign-in before it was shared; read once if the shared file is missing. */
const OLD_SIGN_IN_FILE = join(PROFILE, 'ksis-sign-in.json');

/** KSIS keeps its sign-in tokens in the page's session storage (ksisApp.atid / .rtid), which also dies with the window. */
let lastSession: Record<string, string> = {};

function otherCentresSignIns(): string[] {
  const root = join(process.cwd(), '.ksis-profile');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((d) => join(root, d, 'ksis-sign-in.json'))
    .filter((f) => existsSync(f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

async function rememberSignIn(ctx: BrowserContext, page?: Page) {
  try {
    mkdirSync(PROFILE, { recursive: true });
    if (page && !page.isClosed()) {
      const items = await page
        .evaluate(() => (location.hostname.endsWith('kumon.com') ? Object.fromEntries(Object.entries(sessionStorage)) : {}))
        .catch(() => ({}) as Record<string, string>);
      if (Object.keys(items).length) lastSession = items;
    }
    const state = await ctx.storageState();
    writeFileSync(
      SIGN_IN_FILE,
      JSON.stringify({ cookies: state.cookies.filter((c) => c.domain.includes('kumon.com')), session: lastSession }),
      { mode: 0o600 },
    );
  } catch {
    // Not remembering only means signing in again next time.
  }
}
const LOGIN_TIMEOUT_MS = 15 * 60_000;
/** Sessions start by themselves when there is work, so an idle one need not wait long. */
const IDLE_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 10_000;

/** Score card sheet columns, read from the live KSIS grid (SpreadJS). */
const COL = { ch: 6, date: 8, level: 12, from: 14, to: 15, score1: 17 } as const;
/** Columns KSIS itself rewrites on save (status, dirty flag, ids). Not data. */
const FIRST_META_COL = 29;
const scoreCol = (col: number) => COL.score1 + col - 1;

type RawCard = { title: string; values: unknown[][] };
class Halt extends Error {}
class Stopped extends Error {}

// ─── CenterLine ──────────────────────────────────────────────────────────────────

async function api<T>(path: string, body?: unknown): Promise<T> {
  // A brief outage (the server restarting, Wi-Fi dropping) is retried before giving up.
  let res: Response | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${APP}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status < 500 || attempt >= 5) break;
    } catch (err) {
      if (attempt >= 5) throw err;
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`CenterLine ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
}

let mode: 'check' | 'enter' = 'check';
async function report(update: { status?: string; message?: string | null; log?: string | string[] }) {
  const log = update.log === undefined ? undefined : Array.isArray(update.log) ? update.log : [update.log];
  for (const l of log ?? []) console.log(l);
  const res = await api<{ stopRequested: boolean; mode: string }>('/api/ksis/job', { centreId: CENTRE, jobId: JOB, ...update, log });
  mode = res.mode === 'enter' ? 'enter' : 'check';
  return res.stopRequested;
}

// ─── Browser and write firewall ──────────────────────────────────────────────────

const firewall = { armed: false, allowWrites: 0, allowCentreSwitch: 0, writes: [] as string[], blocked: [] as string[] };
let windowClosed = false;

async function openKsis(): Promise<{ browser: BrowserContext; page: Page }> {
  // A saved profile, so KSIS's own sign-in carries over from the last session.
  const ctx = await chromium.launchPersistentContext(PROFILE, { headless: false, viewport: { width: 1400, height: 900 } });
  const browser = ctx;
  const signInFile = [SIGN_IN_FILE, OLD_SIGN_IN_FILE, ...otherCentresSignIns()].find((f) => existsSync(f));
  if (signInFile) {
    try {
      const saved = JSON.parse(readFileSync(signInFile, 'utf8')) as {
        cookies: Parameters<BrowserContext['addCookies']>[0];
        session?: Record<string, string>;
      };
      if (saved.cookies?.length) await ctx.addCookies(saved.cookies);
      if (saved.session && Object.keys(saved.session).length) {
        lastSession = saved.session;
        // Put the tokens back before KSIS's own code runs, on KSIS pages only.
        await ctx.addInitScript((items: Record<string, string>) => {
          if (!location.hostname.endsWith('kumon.com')) return;
          for (const [k, v] of Object.entries(items)) if (sessionStorage.getItem(k) == null) sessionStorage.setItem(k, v);
        }, saved.session);
      }
    } catch {
      // A damaged file just means signing in again.
    }
  }
  await ctx.route(`${KSIS}/api/**`, async (route) => {
    const req = route.request();
    const url = req.url().split('?')[0] ?? '';
    const isRead = req.method() === 'GET' || /\/api\/[^/]+\/GT[A-Z0-9]*$/i.test(url);
    if (!firewall.armed || isRead) return route.continue();
    // Changing centre (Tools → Change Center Database) is one call that only picks which
    // centre the session works on; it is let through once, and only while switching.
    if (/\/api\/authentication\/LGIC$/i.test(url) && firewall.allowCentreSwitch > 0) {
      firewall.allowCentreSwitch--;
      firewall.writes.push(`${req.method()} ${url}`);
      return route.continue();
    }
    if (/del|erase|remove|purge|clear/i.test(url) || !url.includes('/api/studyplan/') || firewall.allowWrites <= 0) {
      firewall.blocked.push(`${req.method()} ${url}`);
      return route.abort();
    }
    firewall.allowWrites--;
    firewall.writes.push(`${req.method()} ${url}`);
    return route.continue();
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on('close', () => (windowClosed = true));
  ctx.on('close', () => (windowClosed = true));
  setDialogPolicy(page, 'refuse');
  await page.goto(`${KSIS}/#!/home`);
  return { browser, page };
}

/** Alerts are only information. A confirm box is refused, except while saving or clearing. */
function setDialogPolicy(page: Page, policy: 'refuse' | 'accept') {
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    console.log(`KSIS said: "${d.message()}"`);
    // Discarding unsaved edits is always the safe direction: the bot saves only on purpose.
    const discard = /NOT BE SAVED/i.test(d.message());
    void (d.type() === 'alert' || policy === 'accept' || discard ? d.accept() : d.dismiss()).catch(() => {});
  });
}

/**
 * KSIS shows which centre it is working on ("Center  MASON - WEST"). Entering one
 * centre's sheets into another centre's KSIS is the worst mistake available here.
 * Every distinctive word of the CenterLine centre's name ("Kumon of Mason West" →
 * MASON, WEST; "Kumon of Liberty Township" → LIBERTY, TOWNSHIP) must be a word of
 * KSIS's centre, so Mason West never passes for Mason East.
 */
function ourWords(): string[] {
  return CENTRE_NAME.toUpperCase()
    .split(/[^A-Z]+/)
    .filter((w) => w.length >= 4 && w !== 'KUMON');
}
function isOurCentre(label: string): boolean {
  const theirs = new Set(label.toUpperCase().split(/[^A-Z]+/));
  const ours = ourWords();
  return ours.length > 0 && ours.every((w) => theirs.has(w));
}

async function readCentreLabel(page: Page): Promise<string> {
  return page.evaluate(() => {
    const leaf = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Center');
    const box = leaf?.parentElement;
    return box ? (box as HTMLElement).innerText.replace(/^\s*Center\s*/, '').split('\n')[0]!.trim() : '';
  });
}

async function checkKsisCentre(page: Page) {
  let label = '';
  for (let i = 0; i < 20 && !label; i++) {
    label = await readCentreLabel(page).catch(() => '');
    if (!label) await page.waitForTimeout(500).catch(() => {});
  }
  if (!label) throw new Halt('Could not read which centre KSIS is showing');
  if (!isOurCentre(label)) {
    await report({ log: `KSIS is on "${label}". Switching to ${CENTRE_NAME}…` });
    label = await switchCentre(page);
  }
  await report({ log: `KSIS centre: ${label}. Matches ${CENTRE_NAME}.` });
}

/**
 * Tools → Change Center Database, pick the one centre whose name matches ours, OK.
 * Stops (changing nothing) if no centre, or more than one, matches.
 */
async function switchCentre(page: Page): Promise<string> {
  await page.goto(`${KSIS}/#!/home`);
  await page.getByText('Change Center Database', { exact: true }).click({ timeout: 20_000 });
  const rows = page.locator('.modal.in tr.k-master-row');
  await rows.first().waitFor({ timeout: 20_000 });
  const names = (await rows.allInnerTexts()).map((t) => t.trim());
  const matches = names.map((n, i) => ({ n, i })).filter((x) => isOurCentre(x.n));
  if (matches.length !== 1) {
    await page.locator('.modal.in button[ng-click="vm.cancel()"]').click().catch(() => {});
    throw new Stopped(
      matches.length === 0
        ? `This KSIS sign-in cannot open ${CENTRE_NAME} (it has: ${names.join(', ')}). Sign in to KSIS with an account for this centre.`
        : `More than one KSIS centre looks like ${CENTRE_NAME} (${matches.map((m) => m.n).join(', ')}). Switch in KSIS by hand, then start again.`,
    );
  }
  await rows.nth(matches[0]!.i).click();
  firewall.allowCentreSwitch = 1;
  try {
    await page.locator('.modal.in button[ng-click="vm.ok()"]').click();
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(500).catch(() => {});
      const label = await readCentreLabel(page).catch(() => '');
      if (label && isOurCentre(label) && (await page.locator('.modal.in').count()) === 0) {
        await rememberSignIn(page.context(), page);
        return label;
      }
    }
  } finally {
    firewall.allowCentreSwitch = 0;
  }
  throw new Halt(`Switching KSIS to ${CENTRE_NAME} did not take effect`);
}

async function waitForLogin(page: Page) {
  // Already signed in from a previous session? Then there is nothing to wait for.
  for (let i = 0; i < 10; i++) {
    if (await page.getByText('Enter ReportB', { exact: true }).isVisible().catch(() => false)) {
      firewall.armed = true;
      await rememberSignIn(page.context(), page);
      await report({ log: 'Already signed in to KSIS from last time.' });
      return;
    }
    await page.waitForTimeout(800).catch(() => {});
  }
  await report({
    status: 'waiting_login',
    message: 'Sign in to KSIS in the window that just opened. You will stay signed in for next time.',
    log: 'KSIS needs you to sign in (first time, or KSIS ended the last session).',
  });
  const started = Date.now();
  while (Date.now() - started < LOGIN_TIMEOUT_MS) {
    if (windowClosed) throw new Stopped('The KSIS window was closed before signing in.');
    const ok = await page.getByText('Enter ReportB', { exact: true }).isVisible().catch(() => false);
    if (ok) {
      firewall.armed = true;
      await rememberSignIn(page.context(), page);
      return;
    }
    if (await report({})) throw new Stopped('Stopped before signing in.');
    await page.waitForTimeout(3000).catch(() => {});
  }
  throw new Stopped('Nobody signed in to KSIS within 15 minutes.');
}

// ─── Student list (read only) ────────────────────────────────────────────────────

async function refreshRoster(page: Page) {
  await page.goto(`${KSIS}/#!/reportbeditgrid`);
  type R = { classId: string; subjectCd: string; guid: string; id: string; name: string; level: string; no: number | null };
  const read = () =>
    page.evaluate(() => {
      const scopes = [...document.querySelectorAll('.ng-scope')]
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((e) => (window as any).angular.element(e).scope())
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((s: any) => s?.vm?.rbeData?.data);
      const d = scopes[0]?.vm.rbeData;
      if (!d) return null;
      return {
        total: d.total as number,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        rows: (d.data as any[]).map((r) => ({
          classId: String(r.classId),
          subjectCd: r.subject?.subjectCd ?? '',
          guid: r.studentGuid,
          id: String(r.studentId),
          name: r.studentName,
          level: r.currentWorksheet?.worksheetName ?? '',
          no: r.currentWorksheetNo ?? null,
        })),
      };
    });
  let cur: Awaited<ReturnType<typeof read>> = null;
  for (let i = 0; i < 60 && !cur?.rows.length; i++) {
    await page.waitForTimeout(500);
    cur = await read();
  }
  if (!cur) throw new Halt('The KSIS student list (Report B) did not load');
  const all = new Map<string, R>();
  for (let guard = 0; guard < 50 && cur; guard++) {
    for (const r of cur.rows) all.set(`${r.guid}:${r.classId}`, r);
    if (all.size >= cur.total) break;
    const first: string | undefined = cur.rows[0]?.classId;
    await page.locator('.pagination li a', { hasText: '›' }).first().click();
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(300);
      cur = await read();
      if (cur?.rows[0]?.classId !== first) break;
    }
  }
  const students = new Map<string, { studentGuid: string; studentId: string; name: string; subjects: { subject: 'M' | 'R'; classId: string; level: string; currentNo: number | null }[] }>();
  for (const r of all.values()) {
    const subject = r.subjectCd === '010' ? 'M' : r.subjectCd === '022' ? 'R' : null;
    // Report B lists a subject row for some students not enrolled in it; those have no level.
    if (!subject || !r.level) continue;
    const s = students.get(r.guid) ?? { studentGuid: r.guid, studentId: r.id, name: r.name, subjects: [] };
    s.subjects.push({ subject, classId: r.classId, level: r.level, currentNo: r.no });
    students.set(r.guid, s);
  }
  const res = await api<{ students: number; recheckedRows: number }>('/api/ksis/roster', { centreId: CENTRE, students: [...students.values()] });
  await report({ log: `Read the KSIS student list: ${res.students} students.${res.recheckedRows ? ` ${res.recheckedRows} waiting row(s) now match.` : ''}` });
}

// ─── Score cards ─────────────────────────────────────────────────────────────────

async function readRawCard(page: Page): Promise<RawCard> {
  return page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const GC = (window as any).GC;
    const host = document.getElementById('scList');
    const spread = host && GC?.Spread?.Sheets?.findControl(host);
    if (!spread) throw new Error('score card grid not found');
    const sh = spread.getActiveSheet();
    const values: unknown[][] = [];
    for (let r = 0; r < sh.getRowCount(); r++) {
      const row: unknown[] = [];
      for (let c = 0; c < sh.getColumnCount(); c++) row.push(sh.getValue(r, c) ?? null);
      values.push(row);
    }
    // The heading is split across elements ("Score Card Entry" | "Math - Nora Lindqvist / ID…"),
    // so climb from the label until the student's name is in the text.
    let el: Element | null | undefined = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Score Card Entry');
    let title = '';
    for (let i = 0; i < 4 && el; i++, el = el.parentElement) {
      const t = (el as HTMLElement).innerText?.replace(/\s+/g, ' ').trim() ?? '';
      if (/ - .+\/ ?ID/.test(t)) {
        title = t;
        break;
      }
    }
    return { title, values };
  });
}

function toCard(raw: RawCard): CardRow[] {
  const num = (v: unknown) => (v === null || v === '' || v === undefined ? null : Number(v));
  return raw.values
    .map((v, row) => {
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(v[COL.date] ?? ''));
      if (!m) return null;
      return {
        row,
        date: `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`,
        ch: String(v[COL.ch] ?? '').trim(),
        level: String(v[COL.level] ?? '').trim(),
        from: num(v[COL.from]),
        to: num(v[COL.to]),
        scores: Array.from({ length: 10 }, (_, i) => {
          const s = v[COL.score1 + i];
          return s === null || s === undefined || String(s).trim() === '' ? null : String(s).trim();
        }),
      } satisfies CardRow;
    })
    .filter((r): r is CardRow => r !== null);
}

async function openCard(page: Page, who: { studentGuid: string; classId: string; studentName: string; subject: 'M' | 'R' }): Promise<RawCard> {
  await page.goto(`${KSIS}/#!/home`);
  await page.goto(`${KSIS}/#!/scorecardentry/${who.studentGuid}/${who.classId}`);
  // The wrong card is the worst mistake available; KSIS must agree on who and what.
  // Wait for it: after leaving an unsaved card the previous student's card can still be
  // on screen for a moment.
  const subjectName = who.subject === 'M' ? 'Math' : 'Reading';
  const names = who.studentName.split(/\s+/).filter(Boolean);
  const isRight = (t: string) => t.includes(subjectName) && names.every((n) => t.toLowerCase().includes(n.toLowerCase()));
  let raw: RawCard | null = null;
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(500);
    raw = await readRawCard(page).catch(() => null);
    if (raw && raw.title && isRight(raw.title) && toCard(raw).length > 0) return raw;
  }
  if (!raw || !raw.title) throw new Halt(`${who.studentName}'s score card did not load`);
  throw new Halt(`Opened "${raw.title}" but expected ${subjectName} for ${who.studentName}`);
}

/**
 * The score card shows about three weeks. When a sheet's date is outside that, set the
 * card's own date range (KSIS's "Score Card Date Range" dialog — it changes only what
 * the card shows, never data) to a window around the date, and read the card again.
 */
async function showDate(page: Page, date: string): Promise<RawCard | null> {
  const d = new Date(`${date}T12:00:00Z`);
  const at = (offsetDays: number) => {
    const x = new Date(d.getTime() + offsetDays * 86_400_000);
    return `${String(x.getUTCMonth() + 1).padStart(2, '0')}/${String(x.getUTCDate()).padStart(2, '0')}/${x.getUTCFullYear()}`;
  };
  try {
    await toolbarButton(page, 'Enter Date Range').click({ timeout: 10_000 });
    const start = page.locator('#startDate');
    await start.waitFor({ state: 'visible', timeout: 5000 });
    // Set both ends together through the date pickers themselves: typing one box at a
    // time leaves an in-between range (new start, old end) that KSIS can reject as
    // longer than 2 months, and then the card never shows the date.
    const startText = at(-28);
    const endText = at(24);
    const set = await page
      .evaluate(
        ([s, e]) => {
          const $ = (window as unknown as { jQuery?: (sel: string) => { data: (k: string) => unknown } }).jQuery;
          type Picker = { value: (v?: Date) => Date | null; trigger: (ev: string) => void };
          const pick = (sel: string) => ($ ? ($(sel).data('kendoDatePicker') as Picker | undefined) : undefined);
          const sp = pick('#startDate');
          const ep = pick('#endDate');
          if (!sp || !ep) return false;
          const toDate = (t: string) => {
            const [m, d, y] = t.split('/').map(Number);
            return new Date(y!, m! - 1, d!);
          };
          // Walk to the target one end at a time so that every in-between range is
          // itself one KSIS accepts (start before end, at most ~2 months): KSIS checks
          // each change as it happens, and a rejected step leaves the old range.
          const DAY = 86_400_000;
          const LIMIT = 55 * DAY;
          const day = (x: Date | null) => (x ? new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime() : NaN);
          const want = { s: day(toDate(s)), e: day(toDate(e)) };
          const put = (p: Picker, t: number) => {
            p.value(new Date(t));
            p.trigger('change');
          };
          for (let i = 0; i < 12; i++) {
            const S = day(sp.value());
            const E = day(ep.value());
            if (S === want.s && E === want.e) return true;
            if (Number.isNaN(S) || Number.isNaN(E)) {
              put(sp, want.s);
              put(ep, want.e);
              continue;
            }
            if (S > want.s && Math.max(want.s, E - LIMIT) < S) put(sp, Math.max(want.s, E - LIMIT));
            else if (E > want.e) put(ep, Math.max(want.e, S));
            else if (E < want.e) put(ep, Math.min(want.e, S + LIMIT));
            else if (S < want.s) put(sp, Math.min(want.s, E));
            else if (S > want.s) put(ep, S); // squeeze the end in so the start can move on
          }
          return true;
        },
        [startText, endText] as const,
      )
      .catch(() => false);
    const values = async () => [await page.locator('#startDate').inputValue(), await page.locator('#endDate').inputValue()];
    if (!set) {
      // No date-picker API: type them, end first when moving later so no in-between range is too long.
      const [curStart] = await values();
      const later = new Date(startText) > new Date(curStart || startText);
      const order: [string, string][] = later ? [['#endDate', endText], ['#startDate', startText]] : [['#startDate', startText], ['#endDate', endText]];
      for (let pass = 0; pass < 2; pass++) {
        for (const [sel, value] of order) {
          const input = page.locator(sel);
          await input.click({ clickCount: 3 });
          await input.fill(value);
          await input.press('Tab');
        }
      }
    }
    const [gotStart, gotEnd] = await values();
    // KSIS keeps the range at most 2 months by moving the other end itself, so the boxes
    // need not match exactly; what matters is that the row's date is inside the range.
    const want = new Date(at(0)).getTime();
    if (!(new Date(gotStart!).getTime() <= want && want <= new Date(gotEnd!).getTime())) {
      console.log(`Date range did not take: wanted ${startText}–${endText}, the boxes show ${gotStart}–${gotEnd}`);
    }
    await page.locator('button:visible', { hasText: /^OK$/ }).last().click();
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(300);
      const raw = await readRawCard(page).catch(() => null);
      if (raw && toCard(raw).some((r) => r.date === date)) return raw;
    }
  } catch {
    // Fall through: the row goes to the instructor as "date not on the card".
  }
  return null;
}

/**
 * A KSIS toolbar button by its label. KSIS's tooltip library moves a button's title into
 * data-original-title once the page is up, so match either, and only the visible one
 * (a hidden copy of the toolbar keeps the plain title).
 */
function toolbarButton(page: Page, label: 'Save' | 'Clear' | 'Enter Date Range') {
  return page.locator(`[data-original-title="${label}"]:visible, [title="${label}"]:visible`).first();
}

const BUTTON_TEXT: Record<string, string> = { '***': '100%', '100': '100%', '90': '90%', '80': '80%', '70': '70%', '69': '69%', '0': '0' };

/** The score pad's button, never the time pad's (both have a "0"). */
async function scoreButton(page: Page, text: string) {
  const id = await page.evaluate((text) => {
    const label = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Worksheet Score');
    let box: Element | null | undefined = label;
    for (let i = 0; i < 6 && box; i++) {
      const buttons = [...box.querySelectorAll('button')];
      if (buttons.length >= 5 && !buttons.some((b) => b.textContent?.trim() === 'CLR')) {
        const b = buttons.find((x) => x.textContent?.trim() === text);
        if (!b) return null;
        b.setAttribute('data-ksis-bot', `score:${text}`);
        return `score:${text}`;
      }
      box = box.parentElement;
    }
    return null;
  }, text);
  if (!id) throw new Halt(`Could not find the "${text}" score button`);
  return page.locator(`[data-ksis-bot="${id}"]`);
}

/**
 * Selects a cell the way a person does: scroll it into view and click it. KSIS tracks
 * the selected cell itself, from real clicks; selecting through the grid's API alone
 * leaves KSIS writing the next score into whatever cell it last saw selected.
 */
async function selectCell(page: Page, row: number, col: number) {
  const at = await page.evaluate(
    ({ row, col }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const GC = (window as any).GC;
      const host = document.getElementById('scList')!;
      const sh = GC.Spread.Sheets.findControl(host).getActiveSheet();
      sh.showCell(row, col, GC.Spread.Sheets.VerticalPosition.center, GC.Spread.Sheets.HorizontalPosition.center);
      const r = sh.getCellRect(row, col);
      const b = host.getBoundingClientRect();
      return r && r.width > 0 ? { x: b.left + r.x + r.width / 2, y: b.top + r.y + r.height / 2 } : null;
    },
    { row, col },
  );
  if (!at) throw new Halt(`Could not find the score cell (row ${row + 1}, column ${col}) on screen`);
  await page.mouse.click(at.x, at.y);
  await page.waitForTimeout(150);
  const active = await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sh = (window as any).GC.Spread.Sheets.findControl(document.getElementById('scList')).getActiveSheet();
    return { row: sh.getActiveRowIndex(), col: sh.getActiveColumnIndex() };
  });
  if (active.row !== row || active.col !== col) throw new Halt(`Clicked the score cell but KSIS selected row ${active.row + 1}, column ${active.col}`);
}

async function cellValue(page: Page, row: number, col: number): Promise<string> {
  return page.evaluate(
    ({ row, col }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const v = (window as any).GC.Spread.Sheets.findControl(document.getElementById('scList')).getActiveSheet().getValue(row, col);
      return v == null ? '' : String(v).trim();
    },
    { row, col },
  );
}

/**
 * Every data cell that differs between two reads of the same card, matched by DATE.
 * KSIS can show a different window of days after a save, so row positions are not
 * stable; dates are. Only days present in both reads are compared, and only the data
 * columns (KSIS's own ids and flags in the first columns are rewritten on save).
 */
const FIRST_DATA_COL = COL.ch;
function rowsByDate(card: RawCard): Map<string, unknown[]> {
  const m = new Map<string, unknown[]>();
  for (const v of card.values) {
    const d = String(v[COL.date] ?? '').trim();
    if (d) m.set(d, v);
  }
  return m;
}
function isoOf(mdY: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(mdY);
  return m ? `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}` : mdY;
}
function diffCards(a: RawCard, b: RawCard) {
  const out: { date: string; col: number; before: unknown; after: unknown }[] = [];
  const A = rowsByDate(a);
  const B = rowsByDate(b);
  for (const [d, ra] of A) {
    const rb = B.get(d);
    if (!rb) continue;
    for (let c = FIRST_DATA_COL; c < FIRST_META_COL; c++) {
      const x = ra[c] ?? null;
      const y = rb[c] ?? null;
      if (String(x ?? '').trim() !== String(y ?? '').trim()) out.push({ date: isoOf(d), col: c, before: x, after: y });
    }
  }
  return out;
}

/** Null when the only differences are exactly `expected` (sheet column -> value, '' = empty) on the day `date`. */
function onlyThese(before: RawCard, after: RawCard, date: string, expected: Map<number, string>): string | null {
  if (![...rowsByDate(after).keys()].some((d) => isoOf(d) === date)) return `the card no longer shows ${date}, so the change could not be checked`;
  const seen = new Set<number>();
  for (const d of diffCards(before, after)) {
    const want = expected.get(d.col);
    if (d.date !== date || want === undefined) return `something other than a grade changed (${d.date}, column ${d.col}: "${d.before ?? ''}" → "${d.after ?? ''}")`;
    const got = normaliseScore(d.after as string) ?? '';
    if (got !== want) return `column ${d.col} on ${d.date} is "${d.after ?? ''}" but should be "${want}"`;
    seen.add(d.col);
  }
  for (const col of expected.keys()) if (!seen.has(col)) return `the change to column ${col} on ${date} did not appear`;
  return null;
}

function backupFile(tag: string, who: { studentGuid: string; classId: string }, card: RawCard) {
  const dir = join(BACKUPS, new Date().toISOString().slice(0, 10));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${who.studentGuid}-${who.classId}-${Date.now()}-${tag}.json`), JSON.stringify({ takenAt: new Date().toISOString(), card }, null, 1));
}

async function leaveWithoutSaving(page: Page) {
  setDialogPolicy(page, 'accept');
  await page.goto(`${KSIS}/#!/home`);
  setDialogPolicy(page, 'refuse');
}

async function save(page: Page) {
  firewall.allowWrites = 1;
  setDialogPolicy(page, 'accept');
  try {
    // KSIS keeps a hidden copy of the toolbar; only the visible Save is the real one.
    await toolbarButton(page, 'Save').click({ timeout: 10_000 });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(1500);
  } finally {
    firewall.allowWrites = 0;
    setDialogPolicy(page, 'refuse');
  }
}

// ─── One row ─────────────────────────────────────────────────────────────────────

/**
 * For a row whose student is not certain: open every shortlisted student's card (read
 * only) and keep the one that has exactly this packet planned for the day, on a class
 * day. Exactly one, or the row goes back to the instructor.
 */
async function confirmFromShortlist(
  page: Page,
  item: QueueItem,
): Promise<{ item: QueueItem; confirmed: NonNullable<QueueItem['shortlist']>[number] } | { reason: string; resolution?: 'not_in_ksis' | 'practice' }> {
  const fits: NonNullable<QueueItem['shortlist']>[number][] = [];
  const reasons: string[] = [];
  let allNoMatch = true;
  for (const entry of item.shortlist ?? []) {
    const who = { studentGuid: entry.studentGuid, classId: entry.classId, studentName: entry.studentName, subject: item.subject };
    let card = toCard(await openCard(page, who));
    const input = { ...item.input, levelSheets: entry.levelSheets, strict: true, trustSheetNumber: entry.trustSheetNumber, usedDates: item.usedDates[`${entry.studentGuid}:${entry.classId}`] };
    let plan = planEntry(card, input);
    if (plan.kind === 'review' && plan.offCard) {
      const wider = await showDate(page, item.input.classDate);
      if (wider) {
        card = toCard(wider);
        plan = planEntry(card, input);
      }
    }
    if (plan.kind === 'review') {
      reasons.push(`${entry.studentName}: ${plan.reason}`);
      if (!plan.noMatch) allNoMatch = false;
    } else fits.push(entry);
  }
  if (fits.length === 1) {
    const e = fits[0]!;
    return {
      item: {
        ...item,
        studentGuid: e.studentGuid,
        classId: e.classId,
        studentName: e.studentName,
        input: { ...item.input, levelSheets: e.levelSheets, strict: true, trustSheetNumber: e.trustSheetNumber },
        shortlist: undefined,
      },
      confirmed: e,
    };
  }
  if (fits.length > 1) return { reason: `${fits.map((f) => f.studentName).join(' and ')} all have this packet planned that week — pick the right student` };
  const list = item.shortlist ?? [];
  // Nothing on any card matches. A certain student whose level is not planned has done a
  // practice packet; a name that only resembles students is someone not in KSIS.
  // A name that closely matches a KSIS student is that student with a misread packet, not
  // someone outside KSIS: it goes to the instructor instead.
  const looseNamesOnly = list.every((e) => !e.trustSheetNumber && (e.nameScore ?? 0) < 0.8);
  // Practice only when the packet is nowhere on the card. A packet KSIS has planned on
  // some other date (too far from the sheet to be sure) is real work with a misread
  // sheet or date: the instructor decides, it is never dropped quietly.
  const plannedElsewhere = reasons.some((r) => /is planned for/.test(r));
  // The card has the written level planned ("KSIS planned C 145–147 …, no nearby day has
  // C 41"): this is that student with a misread sheet number, never someone outside KSIS.
  const sameLevelPlanned = reasons.some((r) => {
    const m = r.match(/KSIS planned (\S+) \S+ for .*no nearby day has (\S+) /);
    return !!m && m[1] === m[2];
  });
  const resolution = !allNoMatch
    ? undefined
    : list.every((e) => e.trustSheetNumber)
      ? // Never skipped as practice on the bot's own judgement: a misread level letter
        // looks the same (B 101 read as A 101). The instructor decides; Ignore is one click.
        undefined
      : looseNamesOnly && !plannedElsewhere && !sameLevelPlanned
        ? 'not_in_ksis'
        : undefined;
  return { reason: list.length === 1 ? (reasons[0] ?? 'KSIS did not confirm the student') : `KSIS did not confirm any of ${item.studentName}: ${reasons.join('; ')}`, resolution };
}

async function handleRow(page: Page, original: QueueItem): Promise<'written' | 'already' | 'held' | 'checked'> {
  let item = original;
  let confirmed: { studentGuid: string; classId: string; studentName: string } | undefined;
  if (original.shortlist?.length) {
    const r = await confirmFromShortlist(page, original);
    if ('reason' in r) {
      const plan: EntryPlan = { kind: 'review', reason: r.reason };
      await api('/api/ksis/result', { centreId: CENTRE, rowId: original.rowId, mode, plan, resolution: r.resolution });
      const where = r.resolution === 'not_in_ksis' ? 'moved to Not in KSIS' : r.resolution === 'practice' ? 'ignored as a practice packet' : 'sent to you';
      await report({ log: `${original.studentName}: ${where} — ${r.reason}` });
      return 'held';
    }
    item = r.item;
    confirmed = { studentGuid: r.confirmed.studentGuid, classId: r.confirmed.classId, studentName: r.confirmed.studentName };
  }
  const who = `${item.studentName} (${item.subject === 'M' ? 'Math' : 'Reading'})`;
  item = { ...item, input: { ...item.input, usedDates: item.usedDates[`${item.studentGuid}:${item.classId}`] } };
  let before = await openCard(page, item);
  let plan: EntryPlan = planEntry(toCard(before), item.input);
  let widened = false;
  if (plan.kind === 'review' && plan.offCard) {
    const wider = await showDate(page, item.input.classDate);
    if (wider) {
      before = wider;
      widened = true;
      plan = planEntry(toCard(before), item.input);
    }
  }
  // Reading the card again must show the same window, or the comparison means nothing.
  // After a save the card's window of dates can move; try a few times to bring the day
  // back into view before concluding the save cannot be checked.
  const reopen = async (date: string) => {
    let raw = await openCard(page, item);
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((attempt > 0 || !widened) && toCard(raw).some((r) => r.date === date)) return raw;
      raw = (await showDate(page, date)) ?? raw;
      if (toCard(raw).some((r) => r.date === date)) return raw;
      await page.waitForTimeout(1500);
      raw = await openCard(page, item);
    }
    return raw;
  };

  if (plan.kind === 'review') {
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, confirmed });
    await report({ log: `${who}: sent to you — ${plan.reason}` });
    return 'held';
  }
  if (plan.kind === 'already_entered') {
    if (mode === 'enter') await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, confirmed });
    await report({ log: `${who}: already in KSIS` });
    return 'already';
  }
  const grades = plan.cells.map((c) => c.value).join(' ');
  if (mode === 'check') {
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, confirmed });
    await report({ log: `${who}: would enter ${grades} on ${plan.date}` });
    return 'checked';
  }

  backupFile('before', item, before);
  // Typing problems are caught before anything is saved: leave the card unsaved, send
  // this row to the instructor, and carry on with the others.
  const rowScores = async () =>
    (await Promise.all(Array.from({ length: 10 }, (_, i) => cellValue(page, plan.row, COL.score1 + i)))).map((v) => v || '·').join(' ');
  const steps: string[] = [];
  const giveUp = async (why: string): Promise<'held'> => {
    const detail = `${why}. Boxes 1–10 now: ${await rowScores()}. Steps: ${steps.join('; ')}`;
    await leaveWithoutSaving(page);
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, error: `could not type the grades cleanly, so nothing was saved (${why})`, confirmed });
    await report({ log: `${who}: not saved, sent to you — ${detail}` });
    return 'held';
  };
  // One box at a time. KSIS's *** button would fill the whole packet, but its 100%
  // button marks a single box *** — which is what a correct sheet should show.
  for (const cell of plan.cells) {
    await selectCell(page, plan.row, scoreCol(cell.col));
    const button = await scoreButton(page, BUTTON_TEXT[cell.value]!);
    // KSIS greys the score pad out while it is busy, and for good on a card it will not
    // let anyone edit (vm.allowEdit). Wait a little; if it stays grey, hold this row
    // and carry on with the others instead of stopping the whole session.
    let enabled = false;
    for (let i = 0; i < 20 && !enabled; i++) {
      enabled = await button.isEnabled().catch(() => false);
      if (!enabled) await page.waitForTimeout(500);
    }
    if (!enabled) {
      // A card KSIS will not let anyone edit belongs to a discontinued student: nothing
      // was typed; the row goes to Not in KSIS instead of to the instructor.
      await leaveWithoutSaving(page);
      await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan: { kind: 'review', reason: 'KSIS keeps this score card locked: the student is discontinued' }, resolution: 'discontinued', confirmed });
      await report({ log: `${who}: discontinued in KSIS (card locked) — moved to Not in KSIS, nothing typed` });
      return 'held';
    }
    await button.click();
    await page.waitForTimeout(250);
    steps.push(`box ${cell.col} ← ${BUTTON_TEXT[cell.value]}: ${await rowScores()}`);
    const got = normaliseScore(await cellValue(page, plan.row, scoreCol(cell.col)));
    if (got !== cell.value) return giveUp(`box ${cell.col} shows "${got ?? ''}" after pressing ${BUTTON_TEXT[cell.value]}`);
  }
  for (const cell of plan.cells) {
    const got = normaliseScore(await cellValue(page, plan.row, scoreCol(cell.col)));
    if (got !== cell.value) return giveUp(`box ${cell.col} shows "${got ?? ''}" but should be "${cell.value}"`);
  }
  const expected = new Map(plan.cells.map((c) => [scoreCol(c.col), c.value as string]));
  const typed = await readRawCard(page);
  const problem = onlyThese(before, typed, plan.date, expected);
  if (problem) return giveUp(problem);

  await save(page);
  const after = await reopen(plan.date);
  backupFile('after', item, after);
  const saved = onlyThese(before, after, plan.date, expected);
  const change = {
    cardRow: plan.row,
    cardDate: plan.date,
    cells: plan.cells.map((c) => ({ col: c.col, before: null, after: c.value })),
    backup: before,
  };
  if (saved) {
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, change, error: saved, confirmed });
    throw new Halt(`${who}: after saving, ${saved}`);
  }
  await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, change, confirmed });
  await report({ log: `${who}: entered ${grades} on ${plan.date}` });
  return 'written';
}

/** Takes the bot's own grades back out: Clear on exactly those cells, then the same checks. */
async function handleUndo(page: Page, u: UndoItem) {
  const who = `${u.studentName} (${u.subject === 'M' ? 'Math' : 'Reading'})`;
  // Find the day by its date: the card's window of days can move between sessions.
  let before = await openCard(page, u);
  if (!toCard(before).some((r) => r.date === u.cardDate)) before = (await showDate(page, u.cardDate)) ?? before;
  const card = toCard(before).find((r) => r.date === u.cardDate);
  if (!card) {
    await api('/api/ksis/undo-result', { centreId: CENTRE, changeId: u.changeId, ok: false, note: `The score card does not show ${u.cardDate}` });
    return;
  }
  for (const c of u.cells) {
    if (normaliseScore(card.scores[c.col - 1]) !== c.after) {
      await api('/api/ksis/undo-result', {
        centreId: CENTRE,
        changeId: u.changeId,
        ok: false,
        note: `Column ${c.col} has changed since the bot entered it (now "${card.scores[c.col - 1] ?? ''}"), so it was left alone`,
      });
      await report({ log: `${who}: undo skipped — KSIS has changed since` });
      return;
    }
  }
  backupFile('before-undo', u, before);
  const clear = toolbarButton(page, 'Clear');
  setDialogPolicy(page, 'accept');
  try {
    for (const c of u.cells) {
      await selectCell(page, card.row, scoreCol(c.col));
      await clear.click();
      await page.waitForTimeout(300);
    }
  } finally {
    setDialogPolicy(page, 'refuse');
  }
  const expected = new Map(u.cells.map((c) => [scoreCol(c.col), c.before ?? '']));
  const problem = onlyThese(before, await readRawCard(page), u.cardDate, expected);
  if (problem) {
    await leaveWithoutSaving(page);
    await api('/api/ksis/undo-result', { centreId: CENTRE, changeId: u.changeId, ok: false, note: `Not saved: KSIS's Clear did more than remove these grades (${problem}). Remove them by hand.` });
    await report({ log: `${who}: undo not saved — ${problem}` });
    return;
  }
  await save(page);
  let after = await openCard(page, u);
  if (!toCard(after).some((r) => r.date === u.cardDate)) after = (await showDate(page, u.cardDate)) ?? after;
  backupFile('after-undo', u, after);
  const saved = onlyThese(before, after, u.cardDate, expected);
  if (saved) {
    await api('/api/ksis/undo-result', { centreId: CENTRE, changeId: u.changeId, ok: false, note: `After saving, ${saved}` });
    throw new Halt(`${who}: undo — after saving, ${saved}`);
  }
  await api('/api/ksis/undo-result', { centreId: CENTRE, changeId: u.changeId, ok: true, note: `Cleared ${u.cells.length} grade(s) on ${u.cardDate}` });
  await report({ log: `${who}: undone — ${u.cells.length} grade(s) removed from ${u.cardDate}` });
}

// ─── Session ─────────────────────────────────────────────────────────────────────

async function session() {
  if (!SECRET || !CENTRE || !JOB) throw new Error('Missing KSIS_BOT_SECRET, KSIS_CENTRE_ID or job id');
  await report({ log: 'Starting the KSIS window…' });
  const { browser, page } = await openKsis();
  const tally = { written: 0, already: 0, held: 0, checked: 0, undone: 0 };
  const seen = new Map<string, string>();
  try {
    await waitForLogin(page);
    await report({
      status: 'working',
      message: mode === 'enter' ? 'Entering grades into KSIS.' : 'Checking against KSIS. Nothing in KSIS will be changed.',
      log: `Signed in. Mode: ${mode === 'enter' ? 'enter grades' : 'check only — nothing in KSIS is changed'}.`,
    });
    await checkKsisCentre(page);
    await refreshRoster(page);

    let lastWork = Date.now();
    for (;;) {
      if (windowClosed) throw new Stopped('The KSIS window was closed.');
      if (await report({})) throw new Stopped('Stopped from CenterLine.');

      const { items, undos } = await api<{ items: QueueItem[]; undos: UndoItem[] }>(`/api/ksis/queue?centreId=${CENTRE}`);
      const todo = items.filter((i) => seen.get(i.rowId) !== i.updatedAt);
      const work = (mode === 'enter' ? undos.length : 0) + todo.length;

      if (work > 0) {
        lastWork = Date.now();
        await report({ status: 'working', message: `Working through ${work} item(s).` });
        if (mode === 'enter') {
          for (const u of undos) {
            if (windowClosed || (await report({}))) throw new Stopped('Stopped.');
            await handleUndo(page, u);
            tally.undone++;
          }
        }
        for (const item of todo) {
          if (windowClosed || (await report({}))) throw new Stopped('Stopped.');
          tally[await handleRow(page, item)]++;
          seen.set(item.rowId, item.updatedAt);
        }
      } else {
        if (Date.now() - lastWork > IDLE_TIMEOUT_MS) throw new Stopped('Nothing new for 5 minutes.');
        await report({
          status: 'watching',
          message:
            mode === 'enter'
              ? `Watching for rows you finish reviewing — they are entered as soon as they are ready. ${tally.written} entered so far.`
              : `Check finished: ${tally.checked} would be entered, ${tally.held} sent to you. Close the window or press Stop.`,
        });
        await page.waitForTimeout(POLL_MS).catch(() => {});
      }
    }
  } catch (err) {
    const msg = (err as Error).message;
    const summary = mode === 'enter' ? `${tally.written} entered, ${tally.already} already in KSIS, ${tally.held} sent to you, ${tally.undone} undone.` : `${tally.checked} would be entered, ${tally.held} sent to you.`;
    if (err instanceof Stopped) {
      await report({ status: 'stopped', message: `${msg} ${summary}`, log: `Session ended: ${msg} ${summary}` }).catch(() => {});
    } else {
      const dir = join(BACKUPS, 'incidents');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${Date.now()}.json`), JSON.stringify({ error: msg, firewall, tally }, null, 1));
      await report({
        status: 'failed',
        message: `Stopped for safety: ${msg}. Nothing else was touched. ${summary}`,
        log: [`STOPPED FOR SAFETY: ${msg}`, summary],
      }).catch(() => {});
    }
    if (firewall.blocked.length) await report({ log: `Blocked ${firewall.blocked.length} KSIS write attempt(s).` }).catch(() => {});
  } finally {
    await rememberSignIn(browser, page);
    await browser.close().catch(() => {});
  }
}

/**
 * Read-only experiment: how can *** be put in only some boxes of a packet? Opens one
 * student's card, tries ways of doing it, prints what the grade boxes show after each,
 * and leaves WITHOUT saving (the firewall also blocks any save). Run by hand:
 *   node node_modules/tsx/dist/cli.mjs scripts/ksis-bot.ts probe "<KSIS name>" <M|R> <YYYY-MM-DD>
 */
async function probe(name: string, subject: 'M' | 'R', date: string) {
  const { browser, page } = await openKsis();
  try {
    for (let i = 0; i < 20 && !(await page.getByText('Enter ReportB', { exact: true }).isVisible().catch(() => false)); i++) await page.waitForTimeout(1000);
    firewall.armed = true;
    await page.goto(`${KSIS}/#!/reportbeditgrid`);
    const cd = subject === 'M' ? '010' : '022';
    let who: { studentGuid: string; classId: string } | null = null;
    for (let i = 0; i < 40 && !who; i++) {
      await page.waitForTimeout(500);
      who = await page.evaluate(
        ({ name, cd }) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = [...document.querySelectorAll('.ng-scope')].map((e) => (window as any).angular.element(e).scope()).find((x: any) => x?.vm?.rbeData?.data);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const r = s?.vm.rbeData.data.find((x: any) => x.studentName === name && x.subject?.subjectCd === cd);
          return r ? { studentGuid: r.studentGuid, classId: String(r.classId) } : null;
        },
        { name, cd },
      );
      if (!who && i % 8 === 7) await page.locator('.pagination li a', { hasText: '›' }).first().click().catch(() => {});
    }
    if (!who) throw new Error(`${name} not found in Report B`);
    const item = { ...who, studentName: name, subject };
    const open = async () => {
      let raw = await openCard(page, item);
      if (!toCard(raw).some((r) => r.date === date)) raw = (await showDate(page, date)) ?? raw;
      const row = toCard(raw).find((r) => r.date === date);
      if (!row || row.from == null) throw new Error(`no packet on ${date}`);
      return row;
    };
    const boxes = async (r: number) => (await Promise.all(Array.from({ length: 10 }, (_, i) => cellValue(page, r, COL.score1 + i)))).map((v) => v || '·').join(' ');
    const col = (sheet: number) => COL.score1 + ((sheet - 1) % 10);

    // A: select two boxes (click, shift-click), then ***.
    let row = await open();
    console.log(`PROBE packet ${row.level} ${row.from}–${row.to} on ${date}; boxes before: ${await boxes(row.row)}`);
    await selectCell(page, row.row, col(row.from!));
    const at = await page.evaluate(
      ({ r, c }) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const GC = (window as any).GC;
        const host = document.getElementById('scList')!;
        const rect = GC.Spread.Sheets.findControl(host).getActiveSheet().getCellRect(r, c);
        const b = host.getBoundingClientRect();
        return { x: b.left + rect.x + rect.width / 2, y: b.top + rect.y + rect.height / 2 };
      },
      { r: row.row, c: col(row.from! + 1) },
    );
    await page.keyboard.down('Shift');
    await page.mouse.click(at.x, at.y);
    await page.keyboard.up('Shift');
    await (await scoreButton(page, '***')).click();
    await page.waitForTimeout(400);
    console.log(`PROBE A (select ${row.from}–${row.from! + 1}, then ***): ${await boxes(row.row)}`);
    await leaveWithoutSaving(page);

    // B: *** fills the packet; then Delete / Backspace on one box.
    row = await open();
    await selectCell(page, row.row, col(row.from!));
    await (await scoreButton(page, '***')).click();
    await page.waitForTimeout(400);
    console.log(`PROBE B1 (*** on first box): ${await boxes(row.row)}`);
    await selectCell(page, row.row, col(row.to!));
    await page.keyboard.press('Delete');
    await page.waitForTimeout(400);
    console.log(`PROBE B2 (Delete on last box): ${await boxes(row.row)}`);
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(400);
    console.log(`PROBE B3 (Backspace on last box): ${await boxes(row.row)}`);
    await leaveWithoutSaving(page);

    // D: the Time pad's CLR on one score box. E: *** again on a filled box (a toggle?).
    row = await open();
    await selectCell(page, row.row, col(row.from!));
    await (await scoreButton(page, '***')).click();
    await page.waitForTimeout(400);
    await selectCell(page, row.row, col(row.to!));
    const clr = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === 'CLR' && (x as HTMLElement).offsetParent);
      if (!b) return false;
      b.setAttribute('data-ksis-probe', 'clr');
      return true;
    });
    if (clr) {
      await page.locator('[data-ksis-probe="clr"]').click();
      await page.waitForTimeout(400);
    }
    console.log(`PROBE D (CLR on last box): ${await boxes(row.row)}`);
    await selectCell(page, row.row, col(row.to!));
    await (await scoreButton(page, '***')).click();
    await page.waitForTimeout(400);
    console.log(`PROBE E (*** again on last box): ${await boxes(row.row)}`);
    await leaveWithoutSaving(page);

    // C: does the 0 button or the score pad's empty button blank one box?
    row = await open();
    const padTexts = await page.evaluate(() => {
      const label = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Worksheet Score');
      let box: Element | null | undefined = label;
      for (let i = 0; i < 6 && box; i++, box = box.parentElement) {
        const b = [...box.querySelectorAll('button')];
        if (b.length >= 5) return b.map((x) => x.textContent?.trim() ?? '');
      }
      return [];
    });
    console.log(`PROBE score pad buttons: ${JSON.stringify(padTexts)}`);
    await leaveWithoutSaving(page);
    console.log(`PROBE firewall: writes ${JSON.stringify(firewall.writes)} blocked ${JSON.stringify(firewall.blocked)}`);
  } finally {
    await rememberSignIn(browser, page);
    await browser.close().catch(() => {});
  }
}

if (process.argv[2] === 'probe') {
  probe(process.argv[3] ?? '', (process.argv[4] as 'M' | 'R') ?? 'R', process.argv[5] ?? '')
    .catch((e) => console.error('PROBE failed:', e))
    .finally(() => process.exit(0));
} else session()
  .catch(async (err) => {
    console.error(err);
    await report({ status: 'failed', message: (err as Error).message }).catch(() => {});
  })
  .finally(() => process.exit(0));
