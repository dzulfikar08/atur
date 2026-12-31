// Atur Cloud plans bought in the app: checks what the phone or Apple sent with the store itself and
// mirrors it into store_subscriptions. Nothing the client says is trusted: Apple purchases are
// signed JWS chains, Play purchases are read back from Google.
import type { DbClient } from "../db/index";
import type { Env } from "../lib/env";
import type { AppleNotification, AppleTransaction } from "../lib/store/apple";
import {
  PLAY_PRODUCT_IDS,
  createGooglePlayClient,
  googlePlayConfig,
  type GooglePlayClient,
} from "../lib/store/google";
import * as repo from "../repositories/billing";
import type { Plan } from "./billing";

/** "other-account": the store subscription already pays for a different Atur account. */
export type StoreResult =
  | "applied"
  | "pending"
  | "invalid"
  | "other-account"
  | "unmapped"
  | "ignored";

const planOf = (productId: string): Plan => (productId.includes("team") ? "team" : "solo");

async function write(
  db: DbClient,
  row: Omit<repo.StoreSubscriptionInsert, "plan" | "createdAt" | "updatedAt">,
): Promise<"applied" | "other-account"> {
  const now = new Date().toISOString();
  await repo.upsertStore(db, {
    ...row,
    plan: planOf(row.productId),
    createdAt: now,
    updatedAt: now,
  });
  return (await repo.findStoreById(db, row.id))?.userId === row.userId
    ? "applied"
    : "other-account";
}

function applePeriodEnd(t: AppleTransaction, grace: Date | null): Date | null {
  if (t.revocationDate) {
    return t.expiresDate && t.expiresDate < t.revocationDate ? t.expiresDate : t.revocationDate;
  }
  return t.expiresDate && grace && grace > t.expiresDate ? grace : t.expiresDate;
}

/** A verified App Store transaction for `userId`, stated by Apple at `signedAt`. */
export async function applyAppleTransaction(
  db: DbClient,
  userId: string,
  t: AppleTransaction,
  signedAt: Date = t.signedDate,
  grace: Date | null = null,
): Promise<StoreResult> {
  const end = applePeriodEnd(t, grace);
  if (!end) return "invalid";
  return write(db, {
    id: `apple:${t.originalTransactionId}`,
    userId,
    source: "apple",
    productId: t.productId,
    environment: t.environment,
    expiresAt: end.toISOString(),
    orderId: t.transactionId,
    signedAt: signedAt.toISOString(),
  });
}

/** Renewal, plan change, expiry or refund, told by Apple. Only for subscriptions an account holds. */
export async function applyAppleNotification(
  db: DbClient,
  n: AppleNotification,
): Promise<StoreResult> {
  const t = n.transaction;
  if (!t) return "ignored";
  const held = await repo.findStoreById(db, `apple:${t.originalTransactionId}`);
  if (!held) return "unmapped";
  // Refunding an earlier period must not end the one paid for later.
  if (t.revocationDate && held.orderId !== t.transactionId) return "ignored";
  return applyAppleTransaction(
    db,
    held.userId,
    t,
    n.signedDate,
    n.renewalInfo?.gracePeriodExpiresDate ?? null,
  );
}

let cached: { source: string; client: GooglePlayClient } | null = null;

/** null when this server has no Play service account. */
export function playClient(env: Env): GooglePlayClient | null {
  const config = googlePlayConfig(env);
  const source = env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? "";
  if (!config) return null;
  if (cached?.source !== source) {
    // Workers' fetch must be called unbound.
    cached = { source, client: createGooglePlayClient(config, (...a) => fetch(...a)) };
  }
  return cached.client;
}

/** Reads one Play purchase from Google and records it. Throws when Google can't be reached. */
export async function applyPlayPurchase(
  db: DbClient,
  client: GooglePlayClient,
  userId: string,
  purchaseToken: string,
): Promise<StoreResult> {
  const askedAt = new Date();
  const sub = await client.getSubscription(purchaseToken);
  if (!sub || !PLAY_PRODUCT_IDS.includes(sub.productId)) return "invalid";
  // Not charged yet (cash, slow card): nothing is owed until Google says so.
  if (sub.state === "pending" || sub.state === "pending_canceled") return "pending";
  const paid = sub.state === "active" || sub.state === "canceled" || sub.state === "grace";
  if (paid && !sub.expiresAt) return "invalid";
  const end =
    paid || (sub.expiresAt && sub.expiresAt < askedAt) ? (sub.expiresAt ?? askedAt) : askedAt;
  const result = await write(db, {
    id: `google:${purchaseToken}`,
    userId,
    source: "google",
    productId: sub.productId,
    environment: null,
    expiresAt: end.toISOString(),
    orderId: sub.orderId,
    signedAt: askedAt.toISOString(),
  });
  // Last, once the plan is stored: Google refunds a purchase left unacknowledged for 3 days.
  if (result === "applied" && paid && !sub.acknowledged) {
    await client.acknowledge(sub.productId, purchaseToken);
  }
  return result;
}

const HOUR = 3_600_000;

/**
 * Cron: Google is asked again instead of pushing changes to us. Hourly ("due") for periods about to
 * end or recently ended (renewal, payment recovered), daily ("all") for running ones too (refunds).
 */
export async function refreshPlaySubscriptions(
  db: DbClient,
  env: Env,
  which: "due" | "all",
): Promise<number> {
  const client = playClient(env);
  if (!client) return 0;
  const now = Date.now();
  const rows = await repo.listPlayExpiring(
    db,
    new Date(now - 60 * 24 * HOUR).toISOString(),
    which === "all" ? "9999" : new Date(now + 2 * HOUR).toISOString(),
    200,
  );
  let done = 0;
  for (const row of rows) {
    try {
      await applyPlayPurchase(db, client, row.userId, row.id.slice("google:".length));
      done++;
    } catch (e) {
      console.error("play subscription check failed:", e);
    }
  }
  return done;
}
