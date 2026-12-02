import { describe, expect, test } from "bun:test";

import {
  isViewingPane,
  isViewingThread,
  parseAgentNotification,
  parseThreadNotification,
  threadActionDecision,
} from "./agent-notification";

describe("parseAgentNotification", () => {
  test("accepts the agent payload", () => {
    expect(parseAgentNotification({ type: "agent", pane_id: "wR:p2", status: "blocked" })).toEqual({
      paneId: "wR:p2",
      status: "blocked",
    });
    expect(parseAgentNotification({ type: "agent", pane_id: "a:b", status: "done" })?.status).toBe(
      "done",
    );
  });

  test("rejects anything else", () => {
    expect(parseAgentNotification(undefined)).toBeNull();
    expect(parseAgentNotification(null)).toBeNull();
    expect(parseAgentNotification({ type: "issue", pane_id: "wR:p2", status: "done" })).toBeNull();
    expect(parseAgentNotification({ type: "agent", pane_id: "", status: "done" })).toBeNull();
    expect(parseAgentNotification({ type: "agent", pane_id: "wR:p2", status: "idle" })).toBeNull();
    expect(parseAgentNotification({ type: "agent", status: "done" })).toBeNull();
  });
});

describe("isViewingPane", () => {
  test("matches the pane route, encoded or not", () => {
    expect(isViewingPane("/pane/wR:p2", "wR:p2")).toBe(true);
    expect(isViewingPane("/pane/wR%3Ap2", "wR:p2")).toBe(true);
    expect(isViewingPane("/pane/wR:p2?x=1", "wR:p2")).toBe(true);
  });

  test("other routes and other panes don't", () => {
    expect(isViewingPane("/pane/wR:p3", "wR:p2")).toBe(false);
    expect(isViewingPane("/panes", "wR:p2")).toBe(false);
    expect(isViewingPane("/", "wR:p2")).toBe(false);
    expect(isViewingPane("/pane/%E0%A4%A", "wR:p2")).toBe(false);
  });
});

describe("parseThreadNotification", () => {
  test("accepts the thread payload", () => {
    expect(
      parseThreadNotification({
        type: "thread",
        thread_id: "m1~12",
        status: "blocked",
        approval_id: "p1",
      }),
    ).toEqual({ threadId: "m1~12", status: "blocked", approvalId: "p1" });
    expect(parseThreadNotification({ type: "thread", thread_id: "m1~12", status: "done" })).toEqual(
      { threadId: "m1~12", status: "done", approvalId: null },
    );
  });

  test("rejects anything else", () => {
    expect(parseThreadNotification(null)).toBeNull();
    expect(parseThreadNotification({ type: "agent", pane_id: "a", status: "done" })).toBeNull();
    expect(parseThreadNotification({ type: "thread", thread_id: "", status: "done" })).toBeNull();
    expect(parseThreadNotification({ type: "thread", thread_id: "a", status: "idle" })).toBeNull();
    // Each parser only takes its own kind.
    expect(parseAgentNotification({ type: "thread", thread_id: "a", status: "done" })).toBeNull();
  });
});

describe("threadActionDecision", () => {
  const blocked = { threadId: "m~1", status: "blocked" as const, approvalId: "p1" };
  test("maps the notification buttons", () => {
    expect(threadActionDecision("allow", blocked)).toBe("allow");
    expect(threadActionDecision("deny", blocked)).toBe("deny");
  });
  test("a tap, an unknown action or no approval is no decision", () => {
    expect(threadActionDecision("expo.modules.notifications.actions.DEFAULT", blocked)).toBeNull();
    expect(threadActionDecision("allow", { ...blocked, approvalId: null })).toBeNull();
    expect(threadActionDecision("allow", null)).toBeNull();
  });
});

describe("isViewingThread", () => {
  test("matches the thread route, encoded or not", () => {
    expect(isViewingThread("/thread/m1~12", "m1~12")).toBe(true);
    expect(isViewingThread("/thread/m1%7E12", "m1~12")).toBe(true);
  });
  test("other routes don't", () => {
    expect(isViewingThread("/pane/m1~12", "m1~12")).toBe(false);
    expect(isViewingThread("/thread/m1~13", "m1~12")).toBe(false);
    expect(isViewingPane("/thread/m1~12", "m1~12")).toBe(false);
  });
});
