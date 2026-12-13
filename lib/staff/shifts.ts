import 'server-only';
import { and, desc, eq, gte, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db as defaultDb, type Db } from '@/db';
import { staffShift, user as userT, userCentreAccess } from '@/db/schema';
import type { StaffShift, UserRole } from '@/db/schema';

export type ShiftRow = {
  id: string;
  userId: string;
  userName: string;
  /** Two people called "Sam" are only told apart by this in an export. */
  userEmail: string;
  role: UserRole;
  startedAt: Date;
  endedAt: Date | null;
  /** Null while the shift is open — there is no duration until it ends. */
  durationMinutes: number | null;
  endedByName: string | null;
};

/**
 * The people who work at a centre: its own accounts, plus an owner's login that was
 * given this centre too (user_centre_access). That login has no account of its own
 * here, but she still clocks in on this centre's kiosk and shows on its staff list,
 * just as her separate account did before the logins were merged.
 */
export function worksAt(centreId: string): SQL {
  return or(
    eq(userT.centreId, centreId),
    sql`${userT.id} in (select ${userCentreAccess.userId} from ${userCentreAccess} where ${userCentreAccess.centreId} = ${centreId})`,
  )!;
}

/** The signed-in person's open shift, or null if they are not clocked in. */
export async function currentShift(
  userId: string,
  db: Db = defaultDb,
): Promise<StaffShift | null> {
  const rows = await db
    .select()
    .from(staffShift)
    .where(and(eq(staffShift.userId, userId), isNull(staffShift.endedAt)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Starts a shift. Returns the open shift either way, so a double-tap on Clock in is a
 * no-op rather than an error: `staff_shift_one_open_per_user` rejects the second insert
 * and we hand back the one that already exists.
 */
export async function clockIn(
  userId: string,
  centreId: string,
  at: Date = new Date(),
  db: Db = defaultDb,
): Promise<StaffShift> {
  const existing = await currentShift(userId, db);
  if (existing) return existing;

  const inserted = await db
    .insert(staffShift)
    .values({ userId, centreId, startedAt: at })
    .onConflictDoNothing()
    .returning();

  // Lost the race against another tab: whoever won left an open shift behind.
  return inserted[0] ?? (await currentShift(userId, db))!;
}

/**
 * Ends a shift. Scoped to the centre so an instructor closing a forgotten shift can
 * only ever reach their own staff, and `endedBy` records that they did it rather than
 * the person themselves.
 */
export async function clockOut(
  args: { shiftId: string; centreId: string; byUserId: string; at?: Date },
  db: Db = defaultDb,
): Promise<boolean> {
  const updated = await db
    .update(staffShift)
    .set({ endedAt: args.at ?? new Date(), endedBy: args.byUserId })
    .where(
      and(
        eq(staffShift.id, args.shiftId),
        eq(staffShift.centreId, args.centreId),
        isNull(staffShift.endedAt),
      ),
    )
    .returning({ id: staffShift.id });
  return updated.length > 0;
}

export type StaffShiftStatus = {
  userId: string;
  name: string;
  role: UserRole;
  /** The open shift, or null when this person is off shift. */
  shiftId: string | null;
  startedAt: Date | null;
};

/**
 * Everyone on this centre's staff, with their open shift if they have one. Drives the
 * kiosk clock in / out panel, which needs both the people and their current state in
 * one pass — the tablet has no session to ask "who am I" about.
 *
 * Names only. No email, no role beyond the word, and certainly no password hash: the
 * same rule the student roster on that screen follows.
 */
export async function staffShiftStatus(
  centreId: string,
  db: Db = defaultDb,
): Promise<StaffShiftStatus[]> {
  const rows = await db
    .select({
      userId: userT.id,
      name: userT.name,
      role: userT.role,
      shiftId: staffShift.id,
      startedAt: staffShift.startedAt,
    })
    .from(userT)
    .leftJoin(
      staffShift,
      and(eq(staffShift.userId, userT.id), isNull(staffShift.endedAt), eq(staffShift.centreId, centreId)),
    )
    .where(worksAt(centreId))
    .orderBy(userT.name);

  return rows;
}

/**
 * Shifts that started in [from, to), newest first. Always scoped to one centre — the
 * two centres in this system never see each other's data, staff included.
 */
export async function shiftsInRange(
  centreId: string,
  from: Date,
  to: Date,
  db: Db = defaultDb,
): Promise<ShiftRow[]> {
  const rows = await db
    .select({
      id: staffShift.id,
      userId: staffShift.userId,
      userName: userT.name,
      userEmail: userT.email,
      role: userT.role,
      startedAt: staffShift.startedAt,
      endedAt: staffShift.endedAt,
      endedById: staffShift.endedBy,
    })
    .from(staffShift)
    .innerJoin(userT, eq(userT.id, staffShift.userId))
    .where(
      and(
        eq(staffShift.centreId, centreId),
        gte(staffShift.startedAt, from),
        lt(staffShift.startedAt, to),
      ),
    )
    .orderBy(desc(staffShift.startedAt));

  // Second pass rather than a self-join: `ended_by` is set on a small minority of rows.
  const closerIds = [...new Set(rows.map((r) => r.endedById).filter((v): v is string => !!v))];
  const closerNames = new Map<string, string>();
  if (closerIds.length > 0) {
    const people = await db
      .select({ id: userT.id, name: userT.name })
      .from(userT)
      .where(worksAt(centreId));
    for (const p of people) closerNames.set(p.id, p.name);
  }

  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    userName: r.userName,
    userEmail: r.userEmail,
    role: r.role,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    durationMinutes:
      r.endedAt === null
        ? null
        : Math.max(0, (r.endedAt.getTime() - r.startedAt.getTime()) / 60_000),
    endedByName: r.endedById ? (closerNames.get(r.endedById) ?? null) : null,
  }));
}
