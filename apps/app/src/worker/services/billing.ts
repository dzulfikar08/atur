// Atur Cloud plans (Solo $9 / Team $29) unlock the iOS/Android store app after a
// 14-day trial. A plan is bought on the web (Polar; this module mirrors its
// subscription webhooks into billing_subscriptions) or in the app
// (services/storeBilling.ts). Entitlement is derived here from all of them.
import type { DbClient } from "../db/index";
import type { Env } from "../lib/env";
import { nowISO } from "../lib/pagination";
import type { PolarEvent } from "../lib/polar";
import * as repo from "../repositories/billing";

export type Plan = "solo" | "team";

export interface Billing {
  plan: Plan | null;
  status: string | null;
  entitled: boolean;
  managed: boolean;
  /** Paid checkout is open; otherwise new customers join the waitlist. */
  checkoutOpen: boolean;
  /** Where the plan in `plan` was bought; it can only be changed or cancelled there. */
  source: "web" | "apple" | "google" | null;
  /** End of the free trial, past or future; null when it never started. */
  trialEndsAt: string | null;
}

export const TRIAL_DAYS = 14;

export const BILLING_EVENT_TYPES = new Set([
  "subscription.created",
  "subscription.updated",
  "subscription.active",
  "subscription.canceled",
  "subscription.uncanceled",
  "subscription.revoked",
  "subscription.past_due",
]);

export type ApplyResult = "ignored" | "stale" | "applied";

type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose => (v && typeof v === "object" ? (v as Loose) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Map a Polar subscription payload to a row; null when it isn't an Atur plan. */
export function mapSubscription(data: unknown) {
  const sub = obj(data);
  const product = obj(sub.product);
  const meta = obj(product.metadata);
  const plan = str(meta.plan);
  if (meta.app !== "atur" || (plan !== "solo" && plan !== "team")) return null;
  const id = str(sub.id);
  const status = str(sub.status);
  const customer = obj(sub.customer);
  if (!id || !status) return null;
  return {
    polarSubscriptionId: id,
    plan: plan as Plan,
    status,
    customerEmail: str(customer.email) ?? "",
    customerExternalId: str(customer.external_id),
    referenceId: str(obj(sub.metadata).reference_id),
    currentPeriodEnd: str(sub.current_period_end),
    cancelAtPeriodEnd: sub.cancel_at_period_end ? 1 : 0,
    modifiedAt: str(sub.modified_at) ?? str(sub.created_at),
  };
}

async function resolveUserId(
  db: DbClient,
  m: { referenceId: string | null; customerExternalId: string | null; customerEmail: string },
): Promise<string | null> {
  for (const candidate of [m.referenceId, m.customerExternalId]) {
    if (candidate && (await repo.userExists(db, candidate))) return candidate;
  }
  return m.customerEmail ? repo.findUserIdByEmail(db, m.customerEmail) : null;
}

/** Idempotent and out-of-order safe: an event older than the stored one is dropped. */
export async function applySubscriptionEvent(
  db: DbClient,
  event: PolarEvent,
): Promise<ApplyResult> {
  if (!BILLING_EVENT_TYPES.has(event.type)) return "ignored";
  const m = mapSubscription(event.data);
  if (!m) return "ignored";

  const existing = await repo.findById(db, m.polarSubscriptionId);
  if (
    existing?.modifiedAt &&
    m.modifiedAt &&
    Date.parse(m.modifiedAt) < Date.parse(existing.modifiedAt)
  ) {
    return "stale";
  }

  const userId = (await resolveUserId(db, m)) ?? existing?.userId ?? null;
  const now = nowISO();
  await repo.upsert(db, {
    polarSubscriptionId: m.polarSubscriptionId,
    userId,
    customerEmail: m.customerEmail,
    customerExternalId: m.customerExternalId,
    plan: m.plan,
    status: m.status,
    currentPeriodEnd: m.currentPeriodEnd,
    cancelAtPeriodEnd: m.cancelAtPeriodEnd,
    modifiedAt: m.modifiedAt,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  return "applied";
}

type SubState = Pick<
  repo.BillingSubscriptionRow,
  "status" | "currentPeriodEnd" | "cancelAtPeriodEnd"
>;

export function subscriptionGrantsAccess(sub: SubState, now = Date.now()): boolean {
  if (sub.status === "active" || sub.status === "trialing") return true;
  return (
    sub.status === "canceled" &&
    !!sub.cancelAtPeriodEnd &&
    !!sub.currentPeriodEnd &&
    Date.parse(sub.currentPeriodEnd) > now
  );
}

interface OwnPlan {
  plan: Plan;
  status: string;
  source: NonNullable<Billing["source"]>;
  active: boolean;
}

async function ownPlans(db: DbClient, user: { id: string; email: string }): Promise<OwnPlan[]> {
  const [web, store] = await Promise.all([
    repo.listForUser(db, user.id, user.email),
    repo.listStoreForUser(db, user.id),
  ]);
  const now = Date.now();
  return [
    ...web.map((s) => ({
      plan: s.plan as Plan,
      status: s.status,
      source: "web" as const,
      active: subscriptionGrantsAccess(s, now),
    })),
    ...store.map((s) => {
      const active = Date.parse(s.expiresAt) > now;
      return {
        plan: s.plan as Plan,
        status: active ? "active" : "expired",
        source: s.source as "apple" | "google",
        active,
      };
    }),
  ];
}

// Entitled before not, then the better plan.
const rank = (p: OwnPlan) => (p.active ? 2 : 0) + (p.plan === "team" ? 1 : 0);

/**
 * `startTrial`: the caller is using the app (or connecting a machine for it), so an account
 * without a plan starts its one free trial now.
 */
export async function billingFor(
  db: DbClient,
  env: Pick<Env, "ATUR_BILLING_WEBHOOK_SECRET" | "ATUR_CHECKOUT_OPEN">,
  user: { id: string; email: string; isSuperuser?: boolean | number | null },
  opts: { startTrial?: boolean } = {},
): Promise<Billing> {
  const checkoutOpen = env.ATUR_CHECKOUT_OPEN === "1";
  if (!env.ATUR_BILLING_WEBHOOK_SECRET) {
    return {
      plan: null,
      status: null,
      entitled: true,
      managed: false,
      checkoutOpen,
      source: null,
      trialEndsAt: null,
    };
  }
  const best = (await ownPlans(db, user)).sort((a, b) => rank(b) - rank(a))[0] ?? null;
  const base = {
    plan: best?.plan ?? null,
    status: best?.status ?? null,
    managed: true,
    checkoutOpen,
    source: best?.source ?? null,
    trialEndsAt: null,
  };

  if (user.isSuperuser || best?.active) return { ...base, entitled: true };

  const owners = (await repo.workspaceOwnersForMember(db, user.id)).filter((o) => o.id !== user.id);
  if (owners.length) {
    const [web, store] = await Promise.all([
      repo.listTeamForOwners(db, owners),
      repo.storeTeamActive(
        db,
        owners.map((o) => o.id),
        new Date().toISOString(),
      ),
    ]);
    if (store || web.some((s) => subscriptionGrantsAccess(s))) return { ...base, entitled: true };
  }

  let trial = await repo.findTrial(db, user.id);
  if (!trial && opts.startTrial) {
    const now = Date.now();
    trial = await repo.startTrial(db, {
      userId: user.id,
      startedAt: new Date(now).toISOString(),
      endsAt: new Date(now + TRIAL_DAYS * 86_400_000).toISOString(),
    });
  }
  const running = !!trial && Date.parse(trial.endsAt) > Date.now();
  return {
    ...base,
    status: running ? "trialing" : base.status,
    entitled: running,
    trialEndsAt: trial?.endsAt ?? null,
  };
}
