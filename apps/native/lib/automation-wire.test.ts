import { describe, expect, it } from "bun:test";

import {
  describeRun,
  describeTrigger,
  describeWorktree,
  intervalConfig,
  parseAutomation,
  parseRun,
  validBaseRef,
} from "./automation-wire";

const wire = {
  id: "a1",
  name: "Morning triage",
  enabled: true,
  trigger: "schedule",
  config: {
    kind: "daily",
    time: "09:00",
    days: [1, 2, 3, 4, 5],
    timezone: "Asia/Jakarta",
  },
  machine: "m1",
  destination: "new",
  agent: "claude",
  access: "edits",
  prompt: "Triage.",
  next_run_at: 5,
  webhook_url: null,
  last_run: {
    id: "r1",
    source: "schedule",
    status: "missed",
    thread: null,
    detail: "the machine was offline",
    created_at: Date.now(),
  },
};

describe("automations", () => {
  it("reads the wire and describes schedules", () => {
    const a = parseAutomation(wire)!;
    expect(a.trigger).toBe("schedule");
    expect(describeTrigger(a)).toBe("09:00 weekdays (Asia/Jakarta)");
    expect(describeRun(a.last_run!)).toBe("Missed just now: the machine was offline");
    expect(describeTrigger({ ...a, config: { ...a.config, days: [0, 6] } })).toBe(
      "09:00 Sun, Sat (Asia/Jakarta)",
    );
  });

  it("describes webhooks and tolerates odd rows", () => {
    const hook = parseAutomation({
      ...wire,
      trigger: "webhook",
      config: { events: ["push"] },
    })!;
    expect(describeTrigger(hook)).toBe("Webhook: push");
    expect(parseAutomation({ name: "no id" })).toBeNull();
    expect(parseRun({ id: "r", status: "exploded" })?.status).toBe("failed");
  });

  it("reads intervals and worktrees; older servers have neither", () => {
    const a = parseAutomation({
      ...wire,
      config: { kind: "interval", every_ms: 3 * 3_600_000, anchor: 1 },
      project: "p".repeat(32),
      worktree: { base_ref: "main", from_origin: true },
    })!;
    expect(describeTrigger(a)).toBe("Every 3 hours");
    expect(describeTrigger({ ...a, config: { kind: "interval", every_ms: 90 * 60_000 } })).toBe(
      "Every 90 minutes",
    );
    expect(a.worktree).toEqual({ base_ref: "main", from_origin: true });
    expect(describeWorktree(a.worktree!)).toBe("New worktree each run from origin/main");
    expect(describeWorktree({ base_ref: null, from_origin: false })).toBe(
      "New worktree each run from the default branch",
    );
    const old = parseAutomation(wire)!;
    expect(old.worktree).toBeNull();
    expect(old.project).toBeNull();
  });

  it("checks an interval edit and base refs like the server", () => {
    expect(intervalConfig("30")).toEqual({ kind: "interval", every_ms: 30 * 60_000 });
    expect(intervalConfig("4")).toBeNull();
    expect(intervalConfig("1.5")).toBeNull();
    expect(intervalConfig("50000")).toBeNull();
    expect(validBaseRef("release/2")).toBe(true);
    expect(validBaseRef("-x")).toBe(false);
    expect(validBaseRef("a;b")).toBe(false);
  });
});
