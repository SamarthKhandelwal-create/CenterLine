import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  timestamp,
  time,
  primaryKey,
  index,
  uniqueIndex,
  check,
  pgEnum,
  jsonb,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

export const userRole = pgEnum('user_role', ['instructor', 'assistant']);
export const studentStatus = pgEnum('student_status', ['active', 'inactive']);
export const releaseMode = pgEnum('release_mode', ['guardian_pickup', 'self_release']);
export const credentialKind = pgEnum('credential_kind', ['qr', 'pin']);
export const eventType = pgEnum('event_type', ['check_in', 'check_out']);
export const captureMethod = pgEnum('capture_method', [
  'kiosk_qr',
  'kiosk_pin',
  'kiosk_tap',
  'staff',
  'inferred',
  'manual',
]);

export const centre = pgTable('centre', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  timezone: text('timezone').notNull().default('America/New_York'),
  phone: text('phone'),
  closeTime: time('close_time').notNull().default('19:00:00'),
  /**
   * The allowance a student gets by subject count when nobody has set one for them:
   * new students, imports without a minutes column, and "Apply to all students" on
   * /students. See lib/students/expected-minutes.ts.
   */
  oneSubjectMinutes: integer('one_subject_minutes').notNull().default(30),
  twoSubjectMinutes: integer('two_subject_minutes').notNull().default(60),
});

export const user = pgTable(
  'user',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRole('role').notNull(),
    name: text('name').notNull(),
  },
  /**
   * Unique per centre rather than globally: one person can work at two centres under
   * the same address, holding a separate account — and a separate password — at each.
   * Sign-in resolves which of them is meant by trying the password against each row
   * (see app/api/auth/login), so the two must never share one.
   */
  (t) => [uniqueIndex('user_centre_email_unique').on(t.centreId, sql`lower(${t.email})`)],
);

/**
 * Other centres an account may work in, besides its own (`user.centre_id`).
 *
 * One owner runs two centres and wants one sign-in for both. Her account still belongs
 * to one centre — that never changes, so staff lists, the kiosk and every account that
 * has no rows here behave exactly as before. A row here lets the account switch to
 * another centre from the header; the switch is checked against this table on every
 * request (lib/auth/centre-access.ts), so deleting a row takes the access away at once.
 *
 * Granted only by scripts/link-centres.ts, run by a person — there is no screen for it.
 */
export const userCentreAccess = pgTable(
  'user_centre_access',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    /** Who ran the link, for the record. */
    grantedBy: text('granted_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.centreId] })],
);

/**
 * Single-use password reset tokens, emailed to the address on the account.
 *
 * Only the HMAC is stored, the same posture as `credential.token_hash` — a leaked
 * database gives an attacker nothing they can put in a URL. Rows are kept after use
 * rather than deleted so that a second click on the same link can be told apart from
 * a link that never existed, and so a reset shows up in the record at all.
 */
export const passwordResetToken = pgTable(
  'password_reset_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Null means outstanding. Set on redemption, and on supersession by a newer request. */
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('password_reset_token_hash_unique').on(t.tokenHash),
    index('password_reset_token_user_idx').on(t.userId, t.createdAt.desc()),
  ],
);

export const student = pgTable(
  'student',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    firstName: text('first_name').notNull(),
    lastInitial: text('last_initial').notNull(),
    subjects: text('subjects').array().notNull().default(sql`ARRAY[]::text[]`),
    expectedMinutes: integer('expected_minutes').notNull().default(30),
    status: studentStatus('status').notNull().default('active'),
    releaseMode: releaseMode('release_mode').notNull().default('guardian_pickup'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('student_centre_status_idx').on(t.centreId, t.status)],
);

export const guardian = pgTable(
  'guardian',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    smsConsent: boolean('sms_consent').notNull().default(false),
    smsConsentAt: timestamp('sms_consent_at', { withTimezone: true }),
  },
  (t) => [index('guardian_centre_phone_idx').on(t.centreId, t.phone)],
);

export const studentGuardian = pgTable(
  'student_guardian',
  {
    studentId: uuid('student_id')
      .notNull()
      .references(() => student.id, { onDelete: 'cascade' }),
    guardianId: uuid('guardian_id')
      .notNull()
      .references(() => guardian.id, { onDelete: 'cascade' }),
    isPrimary: boolean('is_primary').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.studentId, t.guardianId] }),
    index('student_guardian_guardian_idx').on(t.guardianId),
  ],
);

export const credential = pgTable(
  'credential',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    studentId: uuid('student_id')
      .notNull()
      .references(() => student.id, { onDelete: 'cascade' }),
    kind: credentialKind('kind').notNull(),
    tokenHash: text('token_hash').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    index('credential_token_hash_idx').on(t.tokenHash),
    index('credential_student_idx').on(t.studentId, t.kind),
  ],
);

/**
 * APPEND ONLY. No UPDATE, no DELETE, ever — enforced by database triggers in
 * db/views.sql as well as by convention. A correction inserts a new row whose
 * supersedes_id points at the row it replaces.
 */
export const attendanceEvent = pgTable(
  'attendance_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    studentId: uuid('student_id')
      .notNull()
      .references(() => student.id, { onDelete: 'cascade' }),
    type: eventType('type').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    captureMethod: captureMethod('capture_method').notNull(),
    inferenceBasis: text('inference_basis'),
    confirmedBy: uuid('confirmed_by').references(() => user.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    supersedesId: uuid('supersedes_id'),
  },
  (t) => [
    index('ae_student_occurred_idx').on(t.studentId, t.occurredAt.desc()),
    index('ae_centre_occurred_idx').on(t.centreId, t.occurredAt.desc()),
    index('ae_supersedes_idx')
      .on(t.supersedesId)
      .where(sql`${t.supersedesId} IS NOT NULL`),
  ],
);

/**
 * Staff shifts — who was on the floor, and when.
 *
 * An ordinary table, unlike `attendance_event`: the append-only triggers cover student
 * attendance only, and clocking out is genuinely an update to the shift you started.
 * Student attendance is evidence for a compliance requirement; a staff shift is not,
 * so it does not need the same treatment.
 *
 * The partial unique index is the part that matters. Without it a double-tap on Clock
 * in leaves two open shifts and every duration afterwards is wrong; with it the second
 * insert is rejected by the database rather than by whoever remembers to check.
 */
export const staffShift = pgTable(
  'staff_shift',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    /** Null means on shift. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** Set when an instructor closes someone else's forgotten shift. */
    endedBy: uuid('ended_by').references(() => user.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('staff_shift_centre_started_idx').on(t.centreId, t.startedAt.desc()),
    uniqueIndex('staff_shift_one_open_per_user')
      .on(t.userId)
      .where(sql`${t.endedAt} IS NULL`),
  ],
);

/**
 * Which days a student is expected, and at what time.
 *
 * One row per student per weekday, because that is the unit staff actually change:
 * "move Ava from Thursday to Monday" is one delete and one insert, not an edit of an
 * array. The unique index makes a student-weekday pair exist at most once, so a
 * double-submit cannot schedule the same child twice on one day.
 *
 * `startsAt` is nullable on purpose. The centre rosters carry days with no arrival
 * time against them — the child comes on Monday, whenever they come. Such a row is a
 * real expectation and is counted as one; it simply cannot be late. Forcing a time
 * here would have meant inventing one.
 *
 * `weekday` is 0=Sunday..6=Saturday, matching both JS getUTCDay() and Postgres
 * EXTRACT(DOW), so the same number means the same day on either side of the wire.
 */
export const studentSchedule = pgTable(
  'student_schedule',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    studentId: uuid('student_id')
      .notNull()
      .references(() => student.id, { onDelete: 'cascade' }),
    weekday: integer('weekday').notNull(),
    /** Centre-local wall clock. Null means expected that day at no fixed time. */
    startsAt: time('starts_at'),
    /**
     * "Flex/Monthly" and anything else the file said instead of a time. Kept so the
     * review screen can show what the roster actually claimed rather than a blank.
     */
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('student_schedule_one_per_day').on(t.studentId, t.weekday),
    index('student_schedule_centre_weekday_idx').on(t.centreId, t.weekday),
    // A weekday outside 0-6 is not a day. Rejected by the database rather than by
    // whichever caller remembers to validate.
    check('student_schedule_weekday_range', sql`${t.weekday} BETWEEN 0 AND 6`),
  ],
);

export const messageLog = pgTable(
  'message_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    guardianId: uuid('guardian_id').references(() => guardian.id, { onDelete: 'set null' }),
    studentId: uuid('student_id').references(() => student.id, { onDelete: 'set null' }),
    template: text('template').notNull(),
    body: text('body').notNull(),
    status: text('status').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('message_log_centre_sent_idx').on(t.centreId, t.sentAt.desc())],
);

/**
 * Import provenance. Not part of the domain model — it exists so that a re-import
 * of the same file matches the same students and changes nothing. `first_name` +
 * `last_initial` is not unique in a 200-student centre, so matching needs a real key.
 */
export const studentImportKey = pgTable(
  'student_import_key',
  {
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    studentId: uuid('student_id')
      .notNull()
      .references(() => student.id, { onDelete: 'cascade' }),
    keyKind: text('key_kind').notNull(),
    keyValue: text('key_value').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.centreId, t.keyKind, t.keyValue] }),
    index('student_import_key_student_idx').on(t.studentId),
  ],
);

/**
 * Annual certification. Requirements 4 (staff oversight and training) and 6 (backup
 * and data preservation) describe things the centre does, not things the attendance
 * log can prove — they are confirmed by a named person and re-confirmed each year.
 */
export const complianceAttestation = pgTable(
  'compliance_attestation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    requirementId: text('requirement_id').notNull(),
    confirmedBy: uuid('confirmed_by').references(() => user.id, { onDelete: 'set null' }),
    confirmedByName: text('confirmed_by_name').notNull(),
    note: text('note'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('attestation_centre_req_idx').on(t.centreId, t.requirementId, t.confirmedAt.desc())],
);

/**
 * The KSIS roster, as last read from Report B by the KSIS bot (scripts/ksis-bot.ts).
 * Time-sheet rows are matched against this, not against `student`: KSIS is where the
 * data goes, it carries full names, and its current level per subject is what tells
 * two students with the same first name apart.
 */
export const ksisStudent = pgTable(
  'ksis_student',
  {
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    studentGuid: text('student_guid').notNull(),
    studentId: text('student_id').notNull(),
    /** Family name first, as KSIS shows it. */
    name: text('name').notNull(),
    /** RosterSubject[] — see lib/timesheets/match.ts. */
    subjects: jsonb('subjects').notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.centreId, t.studentGuid] })],
);

/** One uploaded scan of time sheets. The PDF is kept so a reviewer can look at the page. */
export const timesheetUpload = pgTable(
  'timesheet_upload',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    uploadedBy: uuid('uploaded_by').references(() => user.id, { onDelete: 'set null' }),
    fileName: text('file_name').notNull(),
    /** "file:<name>" in .timesheet-uploads/ (see lib/timesheets/pdf-store.ts); older uploads hold base64 inline. */
    pdf: text('pdf').notNull(),
    pageCount: integer('page_count').notNull().default(0),
    /** YYYY-MM-DD. The day the sheets were filled in; every row is entered against it. */
    classDate: text('class_date').notNull(),
    /** What the sheet's own Date box said, per page, for the reviewer to compare. */
    datesWritten: jsonb('dates_written').notNull().default(sql`'[]'::jsonb`),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** reading | done | failed */
    status: text('status').notNull().default('reading'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('timesheet_upload_centre_idx').on(t.centreId, t.createdAt.desc())],
);

/**
 * One handwritten row, what was read from it, and where it is on the way to KSIS.
 *
 * status:
 *   ready            matched and readable; the bot will check it against the KSIS plan
 *   needs_review     a person must look (reason in `issues`)
 *   unmatched        no such student in KSIS — copied to timesheet_unmatched
 *   ignored          the instructor chose not to enter it
 *   entered          written to KSIS and read back
 *   already_entered  KSIS already held exactly these values
 */
export const timesheetRow = pgTable(
  'timesheet_row',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    uploadId: uuid('upload_id')
      .notNull()
      .references(() => timesheetUpload.id, { onDelete: 'cascade' }),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    page: integer('page').notNull(),
    line: integer('line').notNull(),
    /** ExtractedRow exactly as the model returned it. Never edited. */
    raw: jsonb('raw').notNull(),
    /** The same row as an independent second reading saw it (TIMESHEET_CHECK_MODEL), or null. */
    secondRead: jsonb('second_read'),
    /** YYYY-MM-DD from this row's page, when its Date box was readable. Else the upload's date. */
    classDate: text('class_date'),
    /**
     * none: the student is certain. plan: `shortlist` holds who it could be, and the bot
     * enters the row only if exactly one of them has this exact packet planned that day.
     */
    confirm: text('confirm').notNull().default('none'),
    shortlist: jsonb('shortlist').notNull().default(sql`'[]'::jsonb`),
    subject: text('subject'),
    studentGuid: text('student_guid'),
    classId: text('class_id'),
    studentName: text('student_name'),
    /** The student the instructor picked by hand, which overrides name matching. */
    chosenGuid: text('chosen_guid'),
    /** The level-sheet as it stands after any reviewer edit. */
    levelSheet: text('level_sheet'),
    marks: text('marks'),
    allPerfect: boolean('all_perfect').notNull().default(false),
    time: text('time'),
    status: text('status').notNull(),
    issues: jsonb('issues').notNull().default(sql`'[]'::jsonb`),
    warnings: jsonb('warnings').notNull().default(sql`'[]'::jsonb`),
    /** Match candidates a reviewer can choose between. */
    candidates: jsonb('candidates').notNull().default(sql`'[]'::jsonb`),
    /** Accepted "enter it on the day it was planned for" fallback. */
    targetDate: text('target_date'),
    /**
     * A reviewer confirmed the student really did fewer sheets than KSIS planned.
     * Without it a short row is held, because one dash the reader missed looks exactly
     * like a sheet the student skipped, and would shift every score after it.
     */
    allowPartial: boolean('allow_partial').notNull().default(false),
    suggestedDate: text('suggested_date'),
    /** The last plan the bot made for this row, written or not. */
    ksisPlan: jsonb('ksis_plan'),
    /**
     * What became of the row's Time and Comments in KSIS (lib/timesheets/extras.ts
     * ExtrasRecord). Null on an entered row means not done yet: the next session adds them.
     */
    ksisExtras: jsonb('ksis_extras'),
    enteredAt: timestamp('entered_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('timesheet_row_upload_idx').on(t.uploadId, t.page, t.line),
    index('timesheet_row_centre_status_idx').on(t.centreId, t.status),
  ],
);

/**
 * Names on the sheets that are not students in KSIS. Kept apart from the rows that go
 * to KSIS, and shown only to the instructor (/timesheets/unmatched): these are often
 * trial students or children not yet enrolled, and nothing about them is sent anywhere.
 */
export const timesheetUnmatched = pgTable(
  'timesheet_unmatched',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    uploadId: uuid('upload_id')
      .notNull()
      .references(() => timesheetUpload.id, { onDelete: 'cascade' }),
    rowId: uuid('row_id')
      .notNull()
      .references(() => timesheetRow.id, { onDelete: 'cascade' }),
    writtenName: text('written_name').notNull(),
    subject: text('subject'),
    levelSheet: text('level_sheet'),
    time: text('time'),
    marks: text('marks'),
    classDate: text('class_date').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('timesheet_unmatched_row_unique').on(t.rowId),
    index('timesheet_unmatched_centre_idx').on(t.centreId, t.createdAt.desc()),
  ],
);

/**
 * Spellings the instructor has corrected: when they pick Viart for a row written
 * "Vijat", the next "Vijat" is matched to Viart without asking. Visible and removable
 * on /timesheets, because a wrong one would quietly mis-file every later row.
 */
export const ksisAlias = pgTable(
  'ksis_alias',
  {
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    /** normaliseName() of the spelling on the sheet. */
    written: text('written').notNull(),
    studentGuid: text('student_guid').notNull(),
    studentName: text('student_name').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.centreId, t.written] })],
);

/**
 * Every state a time-sheet row has been in, in order — the row's history, like a
 * commit log. Append-only: a revert is a new version, not a deletion.
 */
export const timesheetRowVersion = pgTable(
  'timesheet_row_version',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    rowId: uuid('row_id')
      .notNull()
      .references(() => timesheetRow.id, { onDelete: 'cascade' }),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** read | edit | ignore | restore | revert | ksis_check | ksis_entered | ksis_held | ksis_undone */
    action: text('action').notNull(),
    summary: text('summary').notNull(),
    actor: text('actor').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('timesheet_row_version_unique').on(t.rowId, t.version)],
);

/**
 * Every change the bot made in KSIS: which cells, what they held before and after,
 * and the whole score card as it was beforehand. This is what Undo works from.
 */
export const ksisChange = pgTable(
  'ksis_change',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    rowId: uuid('row_id')
      .notNull()
      .references(() => timesheetRow.id, { onDelete: 'cascade' }),
    studentGuid: text('student_guid').notNull(),
    classId: text('class_id').notNull(),
    studentName: text('student_name').notNull(),
    subject: text('subject').notNull(),
    cardDate: text('card_date').notNull(),
    cardRow: integer('card_row').notNull(),
    /** [{ col, before, after }] — score columns 1–10 only. */
    cells: jsonb('cells').notNull(),
    /** The Time and Comments the bot typed on the same day row ({ time?, comment? }), which Undo also clears. */
    extras: jsonb('extras'),
    /** The score card's full contents before the change. */
    backup: jsonb('backup').notNull(),
    /** applied | undo_requested | undone | undo_failed */
    status: text('status').notNull().default('applied'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
  },
  (t) => [
    index('ksis_change_row_idx').on(t.rowId),
    index('ksis_change_centre_status_idx').on(t.centreId, t.status),
  ],
);

/**
 * One KSIS session: the bot's browser window, from the instructor signing in until it
 * is closed. Started and stopped from /timesheets; the bot reports here as it works.
 */
export const ksisJob = pgTable(
  'ksis_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    centreId: uuid('centre_id')
      .notNull()
      .references(() => centre.id, { onDelete: 'cascade' }),
    /** check: compare with KSIS, change nothing. enter: fill in grades. */
    mode: text('mode').notNull(),
    /** starting | waiting_login | working | watching | stopped | failed */
    status: text('status').notNull().default('starting'),
    message: text('message'),
    log: jsonb('log').notNull().default(sql`'[]'::jsonb`),
    stopRequested: boolean('stop_requested').notNull().default(false),
    startedBy: text('started_by').notNull(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [index('ksis_job_centre_idx').on(t.centreId, t.createdAt.desc())],
);

/**
 * The monthly pull of each centre's student list from its Google Drive spreadsheet
 * (lib/import/sheet-sync.ts). One row per centre: where the list lives, when it is next
 * due, and what the last run did, so a failure is visible and the next run knows when.
 */
export const rosterSync = pgTable('roster_sync', {
  centreId: uuid('centre_id')
    .primaryKey()
    .references(() => centre.id, { onDelete: 'cascade' }),
  /** The Google Drive file id of the spreadsheet. */
  fileId: text('file_id').notNull(),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull(),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  /** ok | failed */
  lastStatus: text('last_status'),
  /** Counts and messages from the last run (SyncResult). */
  lastResult: jsonb('last_result'),
});

export const centreRelations = relations(centre, ({ many }) => ({
  users: many(user),
  students: many(student),
  guardians: many(guardian),
}));

export const studentRelations = relations(student, ({ one, many }) => ({
  centre: one(centre, { fields: [student.centreId], references: [centre.id] }),
  guardians: many(studentGuardian),
  credentials: many(credential),
  events: many(attendanceEvent),
}));

export const guardianRelations = relations(guardian, ({ one, many }) => ({
  centre: one(centre, { fields: [guardian.centreId], references: [centre.id] }),
  students: many(studentGuardian),
}));

export const studentGuardianRelations = relations(studentGuardian, ({ one }) => ({
  student: one(student, { fields: [studentGuardian.studentId], references: [student.id] }),
  guardian: one(guardian, { fields: [studentGuardian.guardianId], references: [guardian.id] }),
}));

export type Centre = typeof centre.$inferSelect;
export type User = typeof user.$inferSelect;
export type Student = typeof student.$inferSelect;
export type Guardian = typeof guardian.$inferSelect;
export type Credential = typeof credential.$inferSelect;
export type AttendanceEvent = typeof attendanceEvent.$inferSelect;
export type MessageLog = typeof messageLog.$inferSelect;
export type StaffShift = typeof staffShift.$inferSelect;
export type StudentSchedule = typeof studentSchedule.$inferSelect;
export type ComplianceAttestation = typeof complianceAttestation.$inferSelect;
export type PasswordResetToken = typeof passwordResetToken.$inferSelect;
export type EventType = (typeof eventType.enumValues)[number];
export type CaptureMethod = (typeof captureMethod.enumValues)[number];
export type UserRole = (typeof userRole.enumValues)[number];
export type KsisStudent = typeof ksisStudent.$inferSelect;
export type TimesheetUpload = typeof timesheetUpload.$inferSelect;
export type TimesheetRow = typeof timesheetRow.$inferSelect;
export type TimesheetUnmatched = typeof timesheetUnmatched.$inferSelect;
export type KsisChange = typeof ksisChange.$inferSelect;
export type KsisJob = typeof ksisJob.$inferSelect;
export type RosterSync = typeof rosterSync.$inferSelect;
export type TimesheetRowVersion = typeof timesheetRowVersion.$inferSelect;
export type UserCentreAccess = typeof userCentreAccess.$inferSelect;
