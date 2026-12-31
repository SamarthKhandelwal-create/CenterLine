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
 * One day row only. The only cells it ever changes are, on one day's row of one card:
 *   the ten score cells, the Time cell and the Comments cell. Levels, plans, Report B
 *   and student records are never edited: any other change on the card makes it leave
 *   without saving.
 * Time and comments are extras. They go in only when KSIS's cell is empty (Time shows
 *   0), are never appended to or overwritten, and a problem with them never stops the
 *   grades: the row is entered again without them and the reason noted on the row.
 *   Rows entered before this get their time and comment in a later session ("extras
 *   only": the same checks, no grade touched), once each.
 * Check mode changes nothing at all.
 * Write firewall. Every KSIS request that is not a read is blocked, except during the
 *   one Save click, where at most one request to the score card service is let through.
 *   Anything that looks like a delete is always blocked.
 * Backup first. The whole card is saved to CenterLine and to .ksis-backups/ before it
 *   is touched; Undo works from that record.
 * Only empty cells. A score, time or comment already in KSIS is never overwritten.
 * Check before saving: after typing, the card must differ from the backup in exactly
 *   the planned cells with the planned values, or the page is left without saving.
 * Check after saving: the card is reopened from KSIS and compared again.
 * Circuit breaker: the first surprise ends the session and leaves every other row alone.
 * It never clicks Clear All Forward, Validate, Submit or anything in Report B, and
 *   never changes the reporting month. It clears only its own entry (grades, and the
 *   time and comment it typed if KSIS still shows them), with the same checks.
 *
 * Dev tools, run by hand on the centre computer (read only, never saves):
 *   node node_modules/tsx/dist/cli.mjs scripts/ksis-bot.ts layout - M
 *     column headers, the score and time pads, and a no-save test of typing a time and
 *     a comment on one card ("-" = the first Math student; or give a KSIS name. "-"
 *     because Windows PowerShell drops an empty "" argument).
 *   KSIS_ONLY_STUDENT="<KSIS name>" in .env.local limits sessions to that one student,
 *     for trying a change on one card before letting it run on all of them.
 */
import '../db/load-env';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { planEntry, normaliseScore, packetHolding, type CardRow, type EntryPlan } from '../lib/timesheets/plan';
import { hasExtras, planExtras, type ExtrasPlan } from '../lib/timesheets/extras';
import type { ExtrasResult, QueueItem, UndoItem } from '../lib/timesheets/service';

const KSIS = 'https://us.ksisstandard.kumon.com';
const APP = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.KSIS_BOT_SECRET ?? '';
const CENTRE = process.env.KSIS_CENTRE_ID ?? '';
const JOB = process.argv[2] ?? process.env.KSIS_JOB_ID ?? '';
const BACKUPS = join(process.cwd(), '.ksis-backups');
const CENTRE_NAME = process.env.KSIS_CENTRE_NAME ?? '';
/** For trying a change on one card first: only this KSIS student's rows are worked on. */
const ONLY_STUDENT = (process.env.KSIS_ONLY_STUDENT ?? '').trim().toLowerCase();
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
/**
 * Set when KSIS shows that the sign-in is no longer good: an API call answered 401, or
 * KSIS's own page signs out (LGO). A saved sign-in can expire while KSIS still draws
 * its signed-in menu, so the menu alone does not prove the bot is signed in.
 */
let ksisSignInRejected = false;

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
/**
 * How many times one session re-judges its held rows. Each entry teaches CenterLine a
 * page's real date, so the pass after it frees more rows; it settles within a few.
 */
const RETRY_PASSES = 4;
/**
 * A whole session's budget. The count above starts again whenever real work happens, so
 * that a row you fix by hand gets the held rows looked at afresh; this one never does,
 * which is what guarantees a session ends rather than circling between the two.
 */
const RETRY_PASSES_TOTAL = 12;
/**
 * How long a finished window waits for the person to close it, if they never do. The
 * other centre does not wait on it: asking for its session stops a watching one.
 */
const DONE_TIMEOUT_MS = 60 * 60_000;
const POLL_MS = 10_000;

/** Score card sheet columns, read from the live KSIS grid (SpreadJS). */
const COL = { ch: 6, date: 8, level: 12, from: 14, to: 15, time: 16, score1: 17, comment: 28 } as const;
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
        // A request that hangs (a dropped connection) counts as a failed attempt.
        signal: AbortSignal.timeout(60_000),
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
          // Set once the saved sign-in proved expired: never put it back after that.
          if (sessionStorage.getItem('centerline.noRestore')) return;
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
    // Signing in (LGI) and out (LGO) touch no student data. A saved sign-in can expire
    // while the page still looks signed in; blocking these then refused the person's
    // own sign-in in the KSIS window.
    if (/\/api\/authentication\/(LGI|LGO)$/i.test(url)) {
      if (/LGO$/i.test(url)) ksisSignInRejected = true;
      return route.continue();
    }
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
  page.on('response', (res) => {
    if (res.status() === 401 && res.url().startsWith(`${KSIS}/api/`)) ksisSignInRejected = true;
  });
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
  // Right after a saved sign-in is reused, KSIS can take a while to draw its header.
  // Wait, then reload the home page and wait again, before giving up.
  let label = '';
  for (let attempt = 0; attempt < 3 && !label; attempt++) {
    if (attempt > 0) {
      await report({ log: 'KSIS has not shown its centre yet. Reloading the home page…' });
      await page.goto(`${KSIS}/#!/home`).catch(() => {});
      await page.reload().catch(() => {});
      await page.getByText('Enter ReportB', { exact: true }).waitFor({ timeout: 20_000 }).catch(() => {});
    }
    for (let i = 0; i < 40 && !label; i++) {
      label = await readCentreLabel(page).catch(() => '');
      if (!label) await page.waitForTimeout(500).catch(() => {});
    }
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

/** KSIS's menu is up and no sign-in form is showing. */
async function looksSignedIn(page: Page): Promise<boolean> {
  const menu = await page.getByText('Enter ReportB', { exact: true }).isVisible().catch(() => false);
  if (!menu) return false;
  const loginForm = await page.locator('input[type="password"]:visible').count().catch(() => 0);
  return loginForm === 0;
}

/**
 * The KSIS sign-in the instructor chose to keep on this computer (Windows Credential
 * Manager, or the Mac keychain), under "CenterLine KSIS". Saved with
 * scripts/helper/ksis-login.ps1 (Windows) or `security add-generic-password` (Mac).
 * Never logged and never sent anywhere but the KSIS sign-in form.
 */
function savedKsisLogin(): { user: string; password: string } | null {
  try {
    if (process.platform === 'win32') {
      const script = join(process.cwd(), 'scripts', 'helper', 'ksis-login.ps1');
      if (!existsSync(script)) return null;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'read'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      }).trim();
      const j = JSON.parse(out) as { user?: string; password?: string } | null;
      return j?.user && j.password ? { user: j.user, password: j.password } : null;
    }
    if (process.platform === 'darwin') {
      const attrs = execFileSync('security', ['find-generic-password', '-s', 'CenterLine KSIS'], { encoding: 'utf8' });
      const user = /"acct"<blob>="([^"]*)"/.exec(attrs)?.[1];
      const password = execFileSync('security', ['find-generic-password', '-s', 'CenterLine KSIS', '-w'], { encoding: 'utf8' }).trim();
      return user && password ? { user, password } : null;
    }
  } catch {
    // Nothing saved, or it could not be read: the person signs in instead.
  }
  return null;
}

let autoSignInTried = false;
/** Fill KSIS's sign-in form from the saved sign-in, once per session (a wrong password must not lock the account). */
async function autoSignIn(page: Page): Promise<boolean> {
  if (autoSignInTried) return false;
  autoSignInTried = true;
  const login = savedKsisLogin();
  if (!login) return false;
  const pw = page.locator('input[type="password"]:visible').first();
  const formShown = await pw.waitFor({ timeout: 20_000 }).then(() => true, () => false);
  if (!formShown) return false;
  const user = page
    .locator('input:visible:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])')
    .first();
  await user.fill(login.user);
  await pw.fill(login.password);
  await pw.press('Enter');
  for (let i = 0; i < 60; i++) {
    if (await looksSignedIn(page)) return true;
    await page.waitForTimeout(500).catch(() => {});
  }
  return false;
}

/** The saved sign-in is dead: drop KSIS's copy of it so KSIS shows its sign-in form. */
async function forgetExpiredSignIn(page: Page) {
  await page
    .evaluate(() => {
      sessionStorage.clear();
      sessionStorage.setItem('centerline.noRestore', '1');
    })
    .catch(() => {});
  await page.goto(`${KSIS}/#!/home`).catch(() => {});
  await page.reload().catch(() => {});
}

async function waitForLogin(page: Page, { fresh = false } = {}) {
  // Already signed in from a previous session? Then there is nothing to wait for — but
  // only if KSIS accepts that sign-in: watch its first calls for a few seconds.
  for (let i = 0; i < 10 && !fresh; i++) {
    if (await looksSignedIn(page)) {
      for (let w = 0; w < 8 && !ksisSignInRejected; w++) await page.waitForTimeout(500).catch(() => {});
      if (!ksisSignInRejected && (await looksSignedIn(page))) {
        firewall.armed = true;
        await rememberSignIn(page.context(), page);
        await report({ log: 'Already signed in to KSIS from last time.' });
        return;
      }
      await report({ log: 'The saved KSIS sign-in has expired.' });
      await forgetExpiredSignIn(page);
      break;
    }
    await page.waitForTimeout(800).catch(() => {});
  }
  ksisSignInRejected = false;
  if (fresh) await forgetExpiredSignIn(page);
  if (await autoSignIn(page)) {
    firewall.armed = true;
    await rememberSignIn(page.context(), page);
    await report({ log: 'Signed in to KSIS with the sign-in saved on this computer.' });
    return;
  }
  await report({
    status: 'waiting_login',
    message: 'Sign in to KSIS in the window that just opened. You will stay signed in for next time.',
    log: 'KSIS needs you to sign in (first time, or KSIS ended the last session).',
  });
  const started = Date.now();
  while (Date.now() - started < LOGIN_TIMEOUT_MS) {
    if (windowClosed) throw new Stopped('The KSIS window was closed before signing in.');
    if (await looksSignedIn(page)) {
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
        time: num(v[COL.time]) ?? 0,
        comment: v[COL.comment] == null || String(v[COL.comment]).trim() === '' ? null : String(v[COL.comment]).trim(),
      } as CardRow;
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

/** How many older stretches of the card (about 7 weeks each) to look through for older work. */
const SEARCH_BACK_WINDOWS = 1;
/**
 * Older work is accepted at most this far before the sheet's date. Further back, an
 * empty packet is more likely one the student skipped than the one on the paper.
 */
const SEARCH_BACK_DAYS = 60;

/**
 * Older work (a packet done weeks before the sheet was scanned) is not on the part of the
 * card KSIS shows. For a student we are sure of, step the card's date range back until a
 * packet holding the written sheet turns up, and plan against that day — only when exactly
 * one packet holds it. Changes only what the card shows, never data.
 */
/** "a, b or c" — a list a person reads, not an array. */
function orList(xs: string[]): string {
  return xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;
}

async function searchBack(page: Page, item: QueueItem): Promise<{ raw: RawCard; plan: EntryPlan } | { seenOn: string } | { ambiguous: string[] } | null> {
  const start = new Date(`${item.input.classDate}T12:00:00Z`).getTime();
  // A page whose Date box could not be believed is looked for further back: nothing is
  // entered out there, but finding the packet tells CenterLine the page's real date.
  const windows = item.page?.dateUnsure ? SEARCH_BACK_WINDOWS + 2 : SEARCH_BACK_WINDOWS;
  for (let w = 1; w <= windows; w++) {
    const centre = new Date(start - w * 50 * 86_400_000).toISOString().slice(0, 10);
    const raw = await showDate(page, centre);
    if (!raw) return null;
    const card = toCard(raw);
    const found = packetHolding(card, item.input.levelSheets);
    if (found === 'passed') return null;
    // The student redid this packet, so KSIS holds the sheet on more than one day and
    // nothing on the paper says which. Naming the days turns it into a question a person
    // can answer in one go, instead of "no nearby day has it" sending them into KSIS.
    if (typeof found === 'object' && 'ambiguous' in found) return found;
    if (found === 'none') continue;
    // Too far back to enter on, but still the day KSIS planned this sheet: reported as
    // evidence for the page's date, and entered on a later pass once the page is re-dated.
    if (start - new Date(`${found.date}T12:00:00Z`).getTime() > SEARCH_BACK_DAYS * 86_400_000) return { seenOn: found.date };
    const plan = planEntry(card, { ...item.input, foundDate: found.date });
    return plan.kind === 'review' ? { seenOn: found.date } : { raw, plan };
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
    for (const old of document.querySelectorAll(`[data-ksis-bot="score:${text}"]`)) old.removeAttribute('data-ksis-bot');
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
 * The time pad's button (1–9, 0, OK, CLR): the group of buttons that has a CLR, which
 * the score pad does not. Separate from the score pad, which also has a "0".
 */
async function timeButton(page: Page, text: string) {
  const found = await page.evaluate((text) => {
    // A mark left on an earlier card's pad must not be mistaken for this one.
    // No named helper functions in here: tsx wraps them in __name(), which does not
    // exist in the page, and page.evaluate then throws.
    for (const old of document.querySelectorAll(`[data-ksis-bot="time:${text}"]`)) old.removeAttribute('data-ksis-bot');
    const groups = [
      ...new Set(
        [...document.querySelectorAll('button')]
          .filter((b) => b.textContent?.trim() === 'CLR' && !!(b as HTMLElement).offsetParent)
          .map((clr) => {
            let box: Element | null = clr.parentElement;
            while (box && box.querySelectorAll('button').length < 12) box = box.parentElement;
            return box;
          })
          .filter((b): b is Element => !!b),
      ),
    ]
      // The time pad is the group with every digit and an OK (the score pad has neither OK nor 1–9).
      .filter((g) => {
        const texts = new Set(
          [...g.querySelectorAll('button')].filter((x) => !!(x as HTMLElement).offsetParent).map((x) => x.textContent?.trim() ?? ''),
        );
        return texts.has('OK') && ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].every((d) => texts.has(d));
      });
    // Nested matches (a pad and a box around it) are one pad: keep the innermost.
    const pads = groups.filter((g) => !groups.some((o) => o !== g && g.contains(o)));
    if (pads.length !== 1) return { id: null, seen: pads.length };
    const b = [...pads[0]!.querySelectorAll('button')].find((x) => x.textContent?.trim() === text && !!(x as HTMLElement).offsetParent);
    if (!b) return { id: null, seen: 1 };
    b.setAttribute('data-ksis-bot', `time:${text}`);
    return { id: `time:${text}`, seen: 1 };
  }, text);
  if (!found.id) throw new Halt(`Could not find the "${text}" button on the time pad (time pads showing: ${found.seen})`);
  return page.locator(`[data-ksis-bot="${found.id}"]`);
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
    if (d.date !== date || want === undefined) return `something other than the planned cells changed (${d.date}, column ${d.col}: "${d.before ?? ''}" → "${d.after ?? ''}")`;
    if (!sameCell(d.col, d.after, want)) return `column ${d.col} on ${d.date} is "${d.after ?? ''}" but should be "${want}"`;
    seen.add(d.col);
  }
  for (const col of expected.keys()) if (!seen.has(col)) return `the change to column ${col} on ${date} did not appear`;
  return null;
}

/** A cell's value against what it should be ('' = empty; an empty Time cell shows 0). */
function sameCell(col: number, value: unknown, want: string): boolean {
  if (col === COL.time) return Number(value ?? 0) === Number(want || 0);
  if (col === COL.comment) return String(value ?? '').trim() === want;
  return (normaliseScore(value as string) ?? '') === want;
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

/** Reopens a card and brings `date` into view (after a save the window of days can move). */
async function reopenAt(page: Page, who: { studentGuid: string; classId: string; studentName: string; subject: 'M' | 'R' }, date: string, widened: boolean): Promise<RawCard> {
  let raw = await openCard(page, who);
  for (let attempt = 0; attempt < 3; attempt++) {
    if ((attempt > 0 || !widened) && toCard(raw).some((r) => r.date === date)) return raw;
    raw = (await showDate(page, date)) ?? raw;
    if (toCard(raw).some((r) => r.date === date)) return raw;
    await page.waitForTimeout(1500);
    raw = await openCard(page, who);
  }
  return raw;
}

/** "time 25 min, comment "…"" for the log. */
function extrasText(e: { time?: number; comment?: string }): string {
  return [e.time !== undefined ? `time ${e.time} min` : '', e.comment !== undefined ? `comment "${e.comment}"` : ''].filter(Boolean).join(', ');
}

/**
 * Types the planned time (on the time pad: digits, then OK) and comment (typed, then
 * Enter) into one day row. Each is read back at once. Returns what went wrong, or null.
 * Nothing is saved here.
 */
async function typeExtras(page: Page, row: number, plan: ExtrasPlan): Promise<string | null> {
  if (plan.time !== undefined) {
    await selectCell(page, row, COL.time);
    const ok = await timeButton(page, 'OK');
    let enabled = false;
    for (let i = 0; i < 10 && !enabled; i++) {
      enabled = await ok.isEnabled().catch(() => false);
      if (!enabled) await page.waitForTimeout(500);
    }
    if (!enabled) return 'KSIS keeps the time pad greyed out on this card';
    for (const digit of String(plan.time)) {
      await (await timeButton(page, digit)).click();
      await page.waitForTimeout(120);
    }
    // The cell only takes the number on OK (which then moves the selection on).
    await ok.click();
    await page.waitForTimeout(300);
    const got = await cellValue(page, row, COL.time);
    if (Number(got || 0) !== plan.time) return `the Time cell shows "${got}" after typing ${plan.time}`;
  }
  if (plan.comment !== undefined) {
    await selectCell(page, row, COL.comment);
    await page.keyboard.type(plan.comment, { delay: 15 });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    const got = await cellValue(page, row, COL.comment);
    if (got !== plan.comment) return `the Comments cell shows "${got}" after typing "${plan.comment}"`;
  }
  return null;
}

function extrasExpected(plan: ExtrasPlan): [number, string][] {
  return [
    ...(plan.time !== undefined ? ([[COL.time, String(plan.time)]] as [number, string][]) : []),
    ...(plan.comment !== undefined ? ([[COL.comment, plan.comment]] as [number, string][]) : []),
  ];
}

/** What KSIS's day row and the sheet say about time and comment, for this item. */
function extrasFor(item: QueueItem, card: CardRow | undefined): ExtrasPlan & { notes: string[] } {
  const want = item.extras;
  if (!want || !card) return { warnings: [], notes: want?.notes ?? [] };
  const p = planExtras(card, want);
  return { ...p, notes: [...want.notes, ...p.warnings] };
}

/**
 * Adds only a time and comment to a day row whose grades are already in KSIS. Same
 * safety as grades: backup, read back, exactly these cells before saving, and again
 * after reopening (a surprise after saving stops the session).
 */
async function writeExtrasOnly(page: Page, item: QueueItem, before: RawCard, date: string, plan: ExtrasPlan & { notes: string[] }, widened: boolean): Promise<ExtrasResult> {
  const who = `${item.studentName} (${item.subject === 'M' ? 'Math' : 'Reading'})`;
  const card = toCard(before).find((r) => r.date === date);
  if (!card) return { status: 'failed', wrote: {}, notes: [...plan.notes, `Time and comment not added: the score card does not show ${date}`] };
  if (!hasExtras(plan)) return { status: 'done', wrote: {}, notes: plan.notes };
  backupFile('before-extras', item, before);
  const problem = (await typeExtras(page, card.row, plan)) ?? onlyThese(before, await readRawCard(page), date, new Map(extrasExpected(plan)));
  if (problem) {
    await leaveWithoutSaving(page);
    await report({ log: `${who}: time and comment not added, nothing saved — ${problem}` });
    return { status: 'failed', wrote: {}, notes: [...plan.notes, `Time and comment not added to KSIS: ${problem}`] };
  }
  await save(page);
  const after = await reopenAt(page, item, date, widened);
  backupFile('after-extras', item, after);
  const saved = onlyThese(before, after, date, new Map(extrasExpected(plan)));
  const wrote = { ...(plan.time !== undefined ? { time: plan.time } : {}), ...(plan.comment !== undefined ? { comment: plan.comment } : {}) };
  if (saved) throw new Halt(`${who}: after saving the time and comment, ${saved}`);
  return { status: 'done', wrote, notes: plan.notes };
}

/** An entered row's time and comment, added in a later session (the backfill). */
async function handleExtrasOnly(page: Page, item: QueueItem): Promise<'written' | 'already' | 'held' | 'checked'> {
  const date = item.extrasOnly!.date;
  const who = `${item.studentName} (${item.subject === 'M' ? 'Math' : 'Reading'})`;
  let before = await openCard(page, item);
  let widened = false;
  if (!toCard(before).some((r) => r.date === date)) {
    const wider = await showDate(page, date);
    if (wider) {
      before = wider;
      widened = true;
    }
  }
  const card = toCard(before).find((r) => r.date === date);
  const plan = extrasFor(item, card);
  if (mode === 'check') {
    await report({ log: `${who}: already in KSIS; ${hasExtras(plan) ? `would add ${extrasText(plan)} on ${date}` : 'no time or comment to add'}${plan.notes.length ? ` (${plan.notes.join('; ')})` : ''}` });
    return 'checked';
  }
  let result: ExtrasResult;
  try {
    result = await writeExtrasOnly(page, item, before, date, plan, widened);
  } catch (err) {
    if (err instanceof Halt) await api('/api/ksis/extras-result', { centreId: CENTRE, rowId: item.rowId, date, status: 'failed', wrote: {}, notes: [`Stopped after saving: ${err.message}`] }).catch(() => {});
    throw err;
  }
  await api('/api/ksis/extras-result', { centreId: CENTRE, rowId: item.rowId, date, ...result });
  if (result.status === 'done' && hasExtras(result.wrote)) {
    await report({ log: `${who}: added ${extrasText(result.wrote)} on ${date}` });
    return 'written';
  }
  if (result.status === 'done') await report({ log: `${who}: nothing to add on ${date}${result.notes.length ? ` (${result.notes.join('; ')})` : ''}` });
  return result.status === 'done' ? 'already' : 'held';
}

/**
 * `skipExtras`: why this row is being entered again without its time and comment
 * (they caused a problem the first time). Grades never wait on them.
 */
async function handleRow(page: Page, original: QueueItem, skipExtras?: string): Promise<'written' | 'already' | 'held' | 'checked'> {
  if (original.extrasOnly) return handleExtrasOnly(page, original);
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
  // A sure student whose exact packet is on the card, just further off than usual: the
  // only packet holding that sheet is the one meant.
  if (plan.kind === 'review' && plan.suggestedDate && !item.input.strict && !item.input.targetDate) {
    const found = packetHolding(toCard(before), item.input.levelSheets);
    const one = typeof found === 'object' && 'date' in found ? found : null;
    const backDays = one ? (Date.parse(item.input.classDate) - Date.parse(one.date)) / 86_400_000 : Infinity;
    if (one && backDays <= SEARCH_BACK_DAYS && backDays >= -14) {
      const again = planEntry(toCard(before), { ...item.input, foundDate: one.date });
      if (again.kind !== 'review') plan = again;
    }
  }
  // A sure student whose sheet is not anywhere near the sheet's date: older work.
  let seenOn: string | undefined;
  let choices: string[] | undefined;
  if (plan.kind === 'review' && plan.noMatch && !item.input.strict && !item.input.targetDate) {
    const older = await searchBack(page, item);
    if (older && 'plan' in older) {
      before = older.raw;
      plan = older.plan;
      widened = true;
    } else if (older && 'ambiguous' in older) {
      choices = older.ambiguous;
    } else if (older) {
      seenOn = older.seenOn;
    }
  }

  if (plan.kind === 'review') {
    const held = choices
      ? {
          ...plan,
          reason: `KSIS has this sheet on ${choices.length} days — ${orList(choices)} — because the packet was done again; say which one`,
          suggestedDate: choices[choices.length - 1],
        }
      : seenOn
        ? // Too far back to enter on its own — an empty packet that old is more likely one
          // the student skipped (two rows once went onto July and September packets and
          // had to be undone). The day itself is still the answer, so it is offered as a
          // button for the instructor to confirm rather than left for them to type.
          { ...plan, seenOn, suggestedDate: seenOn, reason: `${plan.reason}. KSIS has it planned for ${seenOn}` }
        : plan;
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan: held, confirmed });
    await report({ log: `${who}: sent to you — ${held.reason}` });
    return 'held';
  }
  const target = toCard(before).find((r) => r.row === plan.row);
  const extras: ExtrasPlan & { notes: string[] } = skipExtras
    ? { warnings: [], notes: [...(item.extras?.notes ?? []), `Time and comment not added to KSIS: ${skipExtras}`] }
    : extrasFor(item, target);
  const also = hasExtras(extras) ? `, and ${extrasText(extras)}` : '';
  if (plan.kind === 'already_entered') {
    if (mode === 'check') {
      await report({ log: `${who}: already in KSIS${hasExtras(extras) ? `; would add ${extrasText(extras)}` : ''}` });
      return 'already';
    }
    let result: ExtrasResult;
    try {
      result = await writeExtrasOnly(page, item, before, plan.date, extras, widened);
    } catch (err) {
      if (err instanceof Halt) await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, confirmed, extras: { status: 'failed', wrote: {}, notes: [`Stopped after saving: ${err.message}`] } }).catch(() => {});
      throw err;
    }
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, confirmed, extras: result });
    await report({ log: `${who}: already in KSIS${hasExtras(result.wrote) ? `; added ${extrasText(result.wrote)}` : ''}` });
    return 'already';
  }
  const grades = plan.cells.map((c) => c.value).join(' ');
  if (mode === 'check') {
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, confirmed });
    await report({ log: `${who}: would enter ${grades} on ${plan.date}${also}${extras.notes.length ? ` (${extras.notes.join('; ')})` : ''}` });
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
  const gradesOnly = onlyThese(before, await readRawCard(page), plan.date, expected);
  if (gradesOnly) return giveUp(gradesOnly);
  // The grades are right. Now the time and comment; if they misbehave, start this row
  // again without them, so the grades still go in.
  if (hasExtras(extras)) {
    for (const [col, value] of extrasExpected(extras)) expected.set(col, value);
    const problem = (await typeExtras(page, plan.row, extras)) ?? onlyThese(before, await readRawCard(page), plan.date, expected);
    if (problem) {
      await leaveWithoutSaving(page);
      await report({ log: `${who}: the time or comment did not go in cleanly (${problem}); entering the grades without them` });
      return handleRow(page, original, problem);
    }
  }

  await save(page);
  const after = await reopenAt(page, item, plan.date, widened);
  backupFile('after', item, after);
  const saved = onlyThese(before, after, plan.date, expected);
  const wrote = { ...(extras.time !== undefined ? { time: extras.time } : {}), ...(extras.comment !== undefined ? { comment: extras.comment } : {}) };
  const change = {
    cardRow: plan.row,
    cardDate: plan.date,
    cells: plan.cells.map((c) => ({ col: c.col, before: null, after: c.value })),
    backup: before,
  };
  const extrasResult: ExtrasResult = { status: skipExtras ? 'failed' : 'done', wrote, notes: extras.notes };
  if (saved) {
    await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, change, extras: extrasResult, error: saved, confirmed });
    throw new Halt(`${who}: after saving, ${saved}`);
  }
  await api('/api/ksis/result', { centreId: CENTRE, rowId: item.rowId, mode, plan, change, extras: extrasResult, confirmed });
  await report({ log: `${who}: entered ${grades} on ${plan.date}${hasExtras(wrote) ? `, and ${extrasText(wrote)}` : ''}` });
  return 'written';
}

/**
 * Takes the bot's own entry back out: Clear on exactly the grade cells it filled, and
 * Delete on the Time and Comments cells it typed (only those KSIS still shows as the
 * bot left them), then the same checks. If clearing the time or comment misbehaves, the
 * grades are taken out on their own and the time and comment left for a person.
 */
async function handleUndo(page: Page, u: UndoItem, gradesOnly = false) {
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
  // The time and comment are cleared only if they are still what the bot typed.
  const clearTime = !gradesOnly && u.extras?.time !== undefined && (card.time ?? 0) === u.extras.time;
  const clearComment = !gradesOnly && u.extras?.comment !== undefined && card.comment === u.extras.comment;
  const left: string[] = [];
  if (!gradesOnly && u.extras?.time !== undefined && !clearTime) left.push('the time (changed in KSIS since)');
  if (!gradesOnly && u.extras?.comment !== undefined && !clearComment) left.push('the comment (changed in KSIS since)');
  backupFile('before-undo', u, before);
  const clear = toolbarButton(page, 'Clear');
  setDialogPolicy(page, 'accept');
  try {
    for (const c of u.cells) {
      await selectCell(page, card.row, scoreCol(c.col));
      await clear.click();
      await page.waitForTimeout(300);
    }
    for (const [on, col] of [
      [clearTime, COL.time],
      [clearComment, COL.comment],
    ] as const) {
      if (!on) continue;
      await selectCell(page, card.row, col);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(300);
    }
  } finally {
    setDialogPolicy(page, 'refuse');
  }
  const expected = new Map(u.cells.map((c) => [scoreCol(c.col), c.before ?? '']));
  if (clearTime) expected.set(COL.time, '');
  if (clearComment) expected.set(COL.comment, '');
  const problem = onlyThese(before, await readRawCard(page), u.cardDate, expected);
  if (problem) {
    await leaveWithoutSaving(page);
    if (clearTime || clearComment) {
      await report({ log: `${who}: clearing the time or comment did not work cleanly (${problem}); taking out only the grades` });
      return handleUndo(page, u, true);
    }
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
  if (gradesOnly && u.extras && (u.extras.time !== undefined || u.extras.comment !== undefined)) left.push('the time and comment (KSIS would not clear them cleanly)');
  const cleared = [`${u.cells.length} grade(s)`, clearTime ? 'the time' : '', clearComment ? 'the comment' : ''].filter(Boolean).join(', ');
  const note = `Cleared ${cleared} on ${u.cardDate}${left.length ? `. Left in KSIS: ${left.join('; ')} — remove by hand if needed` : ''}`;
  await api('/api/ksis/undo-result', { centreId: CENTRE, changeId: u.changeId, ok: true, note });
  await report({ log: `${who}: undone — ${note}` });
}

// ─── Session ─────────────────────────────────────────────────────────────────────

/** Ask CenterLine to judge the held rows again. Returns how many became enterable. */
async function retryHeld(): Promise<{ queued: number; rowIds?: string[]; rosterKnown: boolean }> {
  return api<{ queued: number; rowIds?: string[]; rosterKnown: boolean }>('/api/ksis/retry', { centreId: CENTRE });
}

async function session() {
  if (!SECRET || !CENTRE || !JOB) throw new Error('Missing KSIS_BOT_SECRET, KSIS_CENTRE_ID or job id');
  // Learn whether this session enters or only checks before deciding anything.
  await report({});

  // Nothing to enter: finish here, without a window. A row being sent to you changes the
  // scan, which asks for a session — and a window that opens, finds nothing and shuts
  // again is only in the way. Held rows get their second look first, in case that frees
  // some: if it does, the window opens with real work to do.
  const first = await api<{ items: QueueItem[]; undos: UndoItem[] }>(`/api/ksis/queue?centreId=${CENTRE}&extras=1`);
  if (!first.items.length && !first.undos.length) {
    const { queued, rosterKnown } = mode === 'enter' ? await retryHeld() : { queued: 0, rosterKnown: true };
    if (!queued && rosterKnown) {
      await report({ status: 'stopped', message: 'Nothing to enter.', log: 'Nothing to enter — no KSIS window was opened.' });
      return;
    }
    if (queued) await report({ log: `A second look at the held rows freed ${queued} — opening KSIS.` });
  }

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
    try {
      await checkKsisCentre(page);
      await refreshRoster(page);
    } catch (e) {
      // KSIS ended the sign-in partway (it can expire on KSIS's side at any time):
      // nothing has been changed yet, so ask for a sign-in and start these steps again.
      if (e instanceof Stopped || !ksisSignInRejected) throw e;
      await report({ log: 'KSIS ended the sign-in. Waiting for a new one…' });
      firewall.armed = false;
      await page.goto(`${KSIS}/#!/home`).catch(() => {});
      await waitForLogin(page, { fresh: true });
      await checkKsisCentre(page);
      await refreshRoster(page);
    }
    if (ONLY_STUDENT) await report({ log: `Only working on "${process.env.KSIS_ONLY_STUDENT}" this session (KSIS_ONLY_STUDENT).` });

    let lastWork = Date.now();
    let retries = 0;
    let retriesTotal = 0;
    /** Rows this session has already put to KSIS and had sent back. */
    const heldHere = new Set<string>();
    for (;;) {
      if (windowClosed) throw new Stopped('The KSIS window was closed.');
      if (await report({})) throw new Stopped('Stopped from CenterLine.');

      const queue = await api<{ items: QueueItem[]; undos: UndoItem[] }>(`/api/ksis/queue?centreId=${CENTRE}&extras=1`);
      const mine = (name: string) => !ONLY_STUDENT || name.toLowerCase().includes(ONLY_STUDENT);
      const items = queue.items.filter((i) => mine(i.studentName));
      const undos = queue.undos.filter((u) => mine(u.studentName));
      const todo = items.filter((i) => seen.get(i.rowId) !== i.updatedAt);
      const work = (mode === 'enter' ? undos.length : 0) + todo.length;

      if (work > 0) {
        lastWork = Date.now();
        // Real work means fresh evidence about the pages these rows came from, so the
        // held rows deserve their passes again — including after you fix one by hand.
        retries = 0;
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
          const outcome = await handleRow(page, item);
          tally[outcome]++;
          if (outcome === 'held') heldHere.add(item.rowId);
          seen.set(item.rowId, item.updatedAt);
        }
      } else if (mode === 'enter' && retries < RETRY_PASSES && retriesTotal < RETRY_PASSES_TOTAL) {
        // The queue is empty, but entering those rows taught CenterLine the real dates of
        // the pages they came from — which is what most held rows were waiting on. Judge
        // them again and carry on in this same window, so the run finishes by itself.
        retries++;
        retriesTotal++;
        await report({ status: 'working', message: 'Looking at the held rows again…' });
        const { queued, rowIds } = await retryHeld();
        // The same rows coming back is not progress: this session has already put each
        // of them to KSIS and been told no. Freeing them again would only walk the same
        // cards until the budget ran out, so the run finishes here instead.
        const fresh = rowIds ? rowIds.filter((id) => !heldHere.has(id)) : [];
        const again = queued - fresh.length;
        if (!queued || (rowIds && !fresh.length)) {
          await report({ log: `Second look ${retriesTotal}: nothing more can go in automatically${again ? ` (the same ${again} row(s) came back)` : ''}.` });
          retries = RETRY_PASSES;
          retriesTotal = RETRY_PASSES_TOTAL;
        } else {
          await report({ log: `Second look ${retriesTotal}: ${fresh.length || queued} more row(s) can go in.` });
          lastWork = Date.now();
        }
      } else {
        // Done. The window stays open for the person to close — it is their record of
        // the run, and anything they fix goes straight in. The other centre is not kept
        // out: asking for its session stops a watching one (lib/ksis/jobs startSession),
        // which the check at the top of this loop obeys.
        if (Date.now() - lastWork > DONE_TIMEOUT_MS) throw new Stopped('Finished.');
        await report({
          status: 'watching',
          message:
            mode === 'enter'
              ? `Finished: ${tally.written} entered, ${tally.held} need you. Anything you fix goes in straight away. Close this window when you are done with it.`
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
    if (firewall.blocked.length) {
      // Which requests, not just how many: a blocked KSIS call is the usual cause of a
      // KSIS "error occurred" pop-up (switching centre, say).
      await report({
        log: `Blocked ${firewall.blocked.length} KSIS write attempt(s): ${[...new Set(firewall.blocked)].join(', ')}`,
      }).catch(() => {});
    }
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

/**
 * Read-only dev tool: every packet KSIS has planned for one student, stepping the card's
 * date range back a window at a time. This is what the bot's own search for older work
 * sees, printed — so a row held with "no nearby day has X" can be checked against the
 * card instead of guessed at. Changes nothing; the firewall blocks any save.
 *   node node_modules/tsx/dist/cli.mjs scripts/ksis-bot.ts card "<KSIS name>" <M|R> <YYYY-MM-DD> [windows]
 */
async function cardHistory(name: string, subject: 'M' | 'R', date: string, windows: number) {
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
    const show = (raw: RawCard, label: string) => {
      const rows = toCard(raw).filter((r) => r.from != null || r.level);
      console.log(`\n--- ${label}: ${rows.length} row(s) ---`);
      for (const r of rows) console.log(`  ${r.date}  ${r.level || '—'} ${r.from ?? ''}${r.to != null ? `–${r.to}` : ''}`);
    };
    show(await openCard(page, item), 'as the card opens');
    const start = Date.parse(`${date}T12:00:00Z`);
    for (let w = 0; w <= windows; w++) {
      const centre = new Date(start - w * 50 * 86_400_000).toISOString().slice(0, 10);
      const raw = await showDate(page, centre);
      if (!raw) { console.log(`\n--- centred on ${centre}: the card would not show it ---`); continue; }
      show(raw, `centred on ${centre} (${w * 50} days back)`);
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Read-only dev tool: what the score card looks like to the bot. Prints the column
 * headers (with which are locked), the score and time pads, then on one empty day row
 * types a time on the time pad and a comment, shows exactly which cells changed, tries
 * clearing them again with Delete, and leaves WITHOUT saving (the firewall also blocks
 * any save). Run by hand on the centre computer:
 *   node node_modules/tsx/dist/cli.mjs scripts/ksis-bot.ts layout - M
 *   node node_modules/tsx/dist/cli.mjs scripts/ksis-bot.ts layout "<KSIS name>" R
 * "-" means the first student in Report B with that subject.
 */
async function layout(name: string, subject: 'M' | 'R') {
  const { browser, page } = await openKsis();
  try {
    for (let i = 0; i < 20 && !(await page.getByText('Enter ReportB', { exact: true }).isVisible().catch(() => false)); i++) await page.waitForTimeout(1000);
    firewall.armed = true;
    await page.goto(`${KSIS}/#!/reportbeditgrid`);
    const cd = subject === 'M' ? '010' : '022';
    let who: { studentGuid: string; classId: string; name: string } | null = null;
    for (let i = 0; i < 40 && !who; i++) {
      await page.waitForTimeout(500);
      who = await page.evaluate(
        ({ name, cd }) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = [...document.querySelectorAll('.ng-scope')].map((e) => (window as any).angular.element(e).scope()).find((x: any) => x?.vm?.rbeData?.data);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const r = s?.vm.rbeData.data.find((x: any) => x.subject?.subjectCd === cd && x.currentWorksheet?.worksheetName && (name === '-' || x.studentName === name));
          return r ? { studentGuid: r.studentGuid, classId: String(r.classId), name: r.studentName as string } : null;
        },
        { name, cd },
      );
      if (!who && i % 8 === 7) await page.locator('.pagination li a', { hasText: '›' }).first().click().catch(() => {});
    }
    if (!who) throw new Error(`${name === '-' ? `No ${subject} student` : name} not found in Report B`);
    const item = { studentGuid: who.studentGuid, classId: who.classId, studentName: who.name, subject };
    const before = await openCard(page, item);
    console.log(`LAYOUT card: ${before.title}`);
    const cols = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const GC = (window as any).GC;
      const sh = GC.Spread.Sheets.findControl(document.getElementById('scList')).getActiveSheet();
      const out: string[] = [];
      for (let c = 0; c < sh.getColumnCount(); c++) {
        const h = sh.getValue(0, c, GC.Spread.Sheets.SheetArea.colHeader);
        const visible = sh.getColumnVisible(c) && sh.getColumnWidth(c) > 0;
        out.push(`${c}:${h ?? ''}${visible ? '' : ' (hidden)'}${sh.getCell(1, c).locked() ? ' [locked]' : ''}`);
      }
      return out;
    });
    console.log(`LAYOUT columns: ${cols.join(' | ')}`);
    const pads = await page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .filter((b) => ['CLR', '***'].includes(b.textContent?.trim() ?? '') && (b as HTMLElement).offsetParent)
        .map((b) => {
          let box: Element | null = b.parentElement;
          while (box && box.querySelectorAll('button').length < 6) box = box.parentElement;
          return box ? [...box.querySelectorAll('button')].map((x) => x.textContent?.trim()).join(' ') : '';
        }),
    );
    console.log(`LAYOUT pads: ${pads.map((p) => `[${p}]`).join(' ')}`);
    const card = toCard(before);
    const row = card.find((r) => r.from != null && (r.time ?? 0) === 0 && !r.comment) ?? card.find((r) => (r.time ?? 0) === 0 && !r.comment);
    if (!row) throw new Error('No day row with an empty time and comment on this card');
    console.log(`LAYOUT test row ${row.row} (${row.date}, ${row.level} ${row.from ?? ''}–${row.to ?? ''}): time ${row.time}, comment ${JSON.stringify(row.comment)}`);
    const problem = await typeExtras(page, row.row, { time: 25, comment: 'CenterLine test', warnings: [] });
    console.log(`LAYOUT typed time 25 and a comment: ${problem ?? 'both read back correctly'}`);
    console.log(`LAYOUT cells changed: ${JSON.stringify(diffCards(before, await readRawCard(page)))}`);
    for (const col of [COL.time, COL.comment]) {
      await selectCell(page, row.row, col);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(300);
      console.log(`LAYOUT after Delete on column ${col}: "${await cellValue(page, row.row, col)}"`);
    }
    console.log(`LAYOUT cells changed after clearing: ${JSON.stringify(diffCards(before, await readRawCard(page)))}`);
    await leaveWithoutSaving(page);
    console.log(`LAYOUT left without saving. Firewall: writes ${JSON.stringify(firewall.writes)} blocked ${JSON.stringify(firewall.blocked)}`);
  } finally {
    await rememberSignIn(browser, page);
    await browser.close().catch(() => {});
  }
}

if (process.argv[2] === 'card') {
  cardHistory(process.argv[3] ?? '', (process.argv[4] as 'M' | 'R') ?? 'M', process.argv[5] ?? '', Number(process.argv[6] ?? 2))
    .then(() => process.exit(0))
    .catch((e) => { console.error(e); process.exit(1); });
} else if (process.argv[2] === 'layout') {
  layout(process.argv[3] ?? '-', (process.argv[4] as 'M' | 'R') ?? 'M')
    .catch((e) => console.error('LAYOUT failed:', e))
    .finally(() => process.exit(0));
} else if (process.argv[2] === 'probe') {
  probe(process.argv[3] ?? '', (process.argv[4] as 'M' | 'R') ?? 'R', process.argv[5] ?? '')
    .catch((e) => console.error('PROBE failed:', e))
    .finally(() => process.exit(0));
} else session()
  .catch(async (err) => {
    console.error(err);
    await report({ status: 'failed', message: (err as Error).message }).catch(() => {});
  })
  .finally(() => process.exit(0));
