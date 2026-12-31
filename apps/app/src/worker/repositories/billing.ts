import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { DbClient } from "../db/index";
import {
  appTrials,
  billingSubscriptions,
  storeSubscriptions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema";

export type BillingSubscriptionRow = typeof billingSubscriptions.$inferSelect;
export type StoreSubscriptionRow = typeof storeSubscriptions.$inferSelect;
export type StoreSubscriptionInsert = typeof storeSubscriptions.$inferInsert;
export type BillingSubscriptionInsert = typeof billingSubscriptions.$inferInsert;

export async function findById(db: DbClient, id: string) {
  const [row] = await db
    .select()
    .from(billingSubscriptions)
    .where(eq(billingSubscriptions.polarSubscriptionId, id))
    .limit(1);
  return row ?? null;
}

export async function upsert(db: DbClient, row: BillingSubscriptionInsert) {
  const { polarSubscriptionId: _id, createdAt: _created, ...set } = row;
  await db
    .insert(billingSubscriptions)
    .values(row)
    .onConflictDoUpdate({ target: billingSubscriptions.polarSubscriptionId, set });
}

export async function findUserIdByEmail(db: DbClient, email: string): Promise<string | null> {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
    .orderBy(users.createdAt)
    .limit(1);
  return row?.id ?? null;
}

export async function userExists(db: DbClient, id: string): Promise<boolean> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.id, id)).limit(1);
  return !!row;
}

/** Subscriptions linked to the user by id or by (case-insensitive) customer email. */
export async function listForUser(db: DbClient, userId: string, email: string) {
  return db
    .select()
    .from(billingSubscriptions)
    .where(
      sql`${billingSubscriptions.userId} = ${userId} or lower(${billingSubscriptions.customerEmail}) = ${email.toLowerCase()}`,
    );
}

/** Owners of the live workspaces the user is an active member of (the user's own ones included). */
export async function workspaceOwnersForMember(db: DbClient, userId: string) {
  const rows = await db
    .select({ id: users.id, email: users.email })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .innerJoin(users, eq(workspaces.ownerId, users.id))
    .where(
      and(
        eq(workspaceMembers.memberId, userId),
        eq(workspaceMembers.isActive, 1),
        sql`${workspaceMembers.deletedAt} is null`,
        sql`${workspaces.deletedAt} is null`,
      ),
    );
  return [...new Map(rows.map((r) => [r.id, r])).values()];
}

export async function listTeamForOwners(
  db: DbClient,
  owners: { id: string; email: string }[],
): Promise<BillingSubscriptionRow[]> {
  const out: BillingSubscriptionRow[] = [];
  for (let i = 0; i < owners.length; i += 45) {
    const part = owners.slice(i, i + 45);
    const emails = part.map((o) => o.email.toLowerCase());
    out.push(
      ...(await db
        .select()
        .from(billingSubscriptions)
        .where(
          and(
            eq(billingSubscriptions.plan, "team"),
            sql`(${inArray(
              billingSubscriptions.userId,
              part.map((o) => o.id),
            )} or lower(${billingSubscriptions.customerEmail}) in (${sql.join(
              emails.map((e) => sql`${e}`),
              sql`, `,
            )}))`,
          ),
        )),
    );
  }
  return out;
}

export async function listStoreForUser(db: DbClient, userId: string) {
  return db.select().from(storeSubscriptions).where(eq(storeSubscriptions.userId, userId));
}

export async function findStoreById(db: DbClient, id: string) {
  const [row] = await db
    .select()
    .from(storeSubscriptions)
    .where(eq(storeSubscriptions.id, id))
    .limit(1);
  return row ?? null;
}

/** Writes what the store said unless a newer statement, or another account, already holds the row. */
export async function upsertStore(db: DbClient, row: StoreSubscriptionInsert) {
  const { id: _id, userId: _user, createdAt: _created, ...set } = row;
  await db
    .insert(storeSubscriptions)
    .values(row)
    .onConflictDoUpdate({
      target: storeSubscriptions.id,
      set,
      setWhere: sql`${storeSubscriptions.userId} = ${row.userId} and ${storeSubscriptions.signedAt} <= ${row.signedAt}`,
    });
}

/** Is a Team plan bought in a store running for any of these workspace owners? */
export async function storeTeamActive(db: DbClient, ownerIds: string[], nowIso: string) {
  for (let i = 0; i < ownerIds.length; i += 90) {
    const [row] = await db
      .select({ id: storeSubscriptions.id })
      .from(storeSubscriptions)
      .where(
        and(
          inArray(storeSubscriptions.userId, ownerIds.slice(i, i + 90)),
          eq(storeSubscriptions.plan, "team"),
          gt(storeSubscriptions.expiresAt, nowIso),
        ),
      )
      .limit(1);
    if (row) return true;
  }
  return false;
}

/** Play subscriptions whose period ends in the given window, soonest first. */
export async function listPlayExpiring(db: DbClient, after: string, before: string, limit: number) {
  return db
    .select()
    .from(storeSubscriptions)
    .where(
      and(
        eq(storeSubscriptions.source, "google"),
        gt(storeSubscriptions.expiresAt, after),
        lt(storeSubscriptions.expiresAt, before),
      ),
    )
    .orderBy(storeSubscriptions.updatedAt)
    .limit(limit);
}

export async function findTrial(db: DbClient, userId: string) {
  const [row] = await db.select().from(appTrials).where(eq(appTrials.userId, userId)).limit(1);
  return row ?? null;
}

/** One trial per account: a second start keeps the first row. */
export async function startTrial(db: DbClient, row: typeof appTrials.$inferInsert) {
  await db.insert(appTrials).values(row).onConflictDoNothing();
  return findTrial(db, row.userId);
}

export async function deleteStoreForUser(db: DbClient, userId: string) {
  await db.delete(storeSubscriptions).where(eq(storeSubscriptions.userId, userId));
  await db.delete(appTrials).where(eq(appTrials.userId, userId));
}
