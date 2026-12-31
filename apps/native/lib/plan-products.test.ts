import { expect, test } from "bun:test";
import type { Billing } from "@/lib/api";
import { planSummary, plansToOffer } from "@/lib/plan-products";

const base: Billing = {
  plan: null,
  status: null,
  entitled: false,
  managed: true,
  source: null,
  trial_ends_at: null,
};
const now = Date.parse("2027-01-01T00:00:00Z");
const trial = {
  ...base,
  entitled: true,
  status: "trialing",
  trial_ends_at: "2027-01-14T12:00:00Z",
};
const solo = { ...base, entitled: true, plan: "solo" as const, status: "active" };

test("a trial and a lapsed account are offered both plans", () => {
  expect(plansToOffer(trial, "apple")).toEqual(["solo", "team"]);
  expect(plansToOffer({ ...solo, entitled: false, source: "apple" }, "apple")).toEqual([
    "solo",
    "team",
  ]);
});

test("a paid plan is only upgraded in the store that sold it", () => {
  expect(plansToOffer({ ...solo, source: "apple" }, "apple")).toEqual(["team"]);
  expect(plansToOffer({ ...solo, source: "google" }, "apple")).toEqual([]);
  expect(plansToOffer({ ...solo, source: "web" }, "google")).toEqual([]);
  expect(plansToOffer({ ...solo, plan: "team", source: "apple" }, "apple")).toEqual([]);
});

test("nothing is sold to a member covered by a team, or on a self-hosted server", () => {
  expect(plansToOffer({ ...base, entitled: true }, "apple")).toEqual([]);
  expect(plansToOffer({ ...base, managed: false, entitled: true }, "apple")).toEqual([]);
});

test("summary", () => {
  expect(planSummary(trial, now)).toBe("Free trial, 14 days left");
  expect(planSummary({ ...solo, source: "web" }, now)).toBe("Atur Solo");
  expect(planSummary(base, now)).toBe("No plan");
  expect(planSummary({ ...base, managed: false }, now)).toBeNull();
});
