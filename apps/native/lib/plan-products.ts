import type { Billing } from "@/lib/api";

export type Plan = "solo" | "team";
export const PLANS: readonly Plan[] = ["solo", "team"];

/** Store product ids; prices live in the stores. The server accepts only these (lib/store/*). */
export const APPLE_PRODUCT: Record<Plan, string> = {
  solo: "com.diatur.app.solo.monthly",
  team: "com.diatur.app.team.monthly",
};
export const PLAY_PRODUCT: Record<Plan, string> = { solo: "solo", team: "team" };
export const PLAY_BASE_PLAN = "monthly";
export const PLAY_PACKAGE = "com.diatur.app";

export const PLAN_NAME: Record<Plan, string> = { solo: "Atur Solo", team: "Atur Team" };
export const PLAN_BLURB: Record<Plan, string> = {
  solo: "For one person: the app on your account.",
  team: "For a team: the app for everyone in the workspaces you own.",
};

/** Paid and running, wherever it was bought. The trial is not a plan. */
export const hasPaidPlan = (b: Billing): boolean => b.entitled && b.source != null;

export const onTrial = (b: Billing): boolean =>
  b.entitled && b.source == null && b.status === "trialing";

/**
 * Plans to offer. A plan bought elsewhere (the web, the other store) can only be changed there, so
 * nothing is offered on top of it: the account would pay twice.
 */
export function plansToOffer(b: Billing, store: "apple" | "google"): Plan[] {
  if (!b.managed) return [];
  if (!hasPaidPlan(b)) return b.entitled && !onTrial(b) ? [] : [...PLANS];
  return b.source === store && b.plan === "solo" ? ["team"] : [];
}

/** One line on where the account stands; null when no plan is ever needed. */
export function planSummary(b: Billing, now = Date.now()): string | null {
  if (!b.managed) return null;
  if (hasPaidPlan(b)) return b.plan ? PLAN_NAME[b.plan] : "Active";
  if (onTrial(b) && b.trial_ends_at) {
    const days = Math.max(1, Math.ceil((Date.parse(b.trial_ends_at) - now) / 86_400_000));
    return `Free trial, ${days} ${days === 1 ? "day" : "days"} left`;
  }
  return b.entitled ? "Included" : "No plan";
}
