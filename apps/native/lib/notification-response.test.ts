import { describe, expect, test } from "bun:test";

import {
  createResponseHandler,
  type ResponseEffects,
  type ResponseLike,
} from "./notification-response";

const DEFAULT = "expo.modules.notifications.actions.DEFAULT";

function response(action: string, data: unknown, identifier = "n1"): ResponseLike {
  return { actionIdentifier: action, notification: { request: { identifier, content: { data } } } };
}

const blocked = { type: "thread", thread_id: "m1~12", status: "blocked", approval_id: "p1" };

function setup(answer: ResponseEffects["answer"] = async () => ({ ok: true }), pathname = "/") {
  const calls: string[] = [];
  const effects: ResponseEffects = {
    pathname: () => pathname,
    answer: (threadId, approvalId, decision) => {
      calls.push(`answer ${threadId} ${approvalId} ${decision}`);
      return answer(threadId, approvalId, decision);
    },
    dismiss: (id) => calls.push(`dismiss ${id}`),
    reportFailure: (thread, message) => calls.push(`failed ${thread.threadId} ${message}`),
    openThread: (id, approval) => calls.push(`open thread ${id} ${approval}`),
    openPane: (id) => calls.push(`open pane ${id}`),
    refresh: (list) => calls.push(`refresh ${list}`),
  };
  return { calls, handle: createResponseHandler(effects) };
}

describe("notification responses", () => {
  test("Allow answers once, even when the response surfaces twice", async () => {
    const { calls, handle } = setup();
    await handle(response("allow", blocked));
    await handle(response("allow", blocked));
    expect(calls).toEqual(["dismiss n1", "answer m1~12 p1 allow", "refresh threads"]);
  });

  test("Deny answers deny", async () => {
    const { calls, handle } = setup();
    await handle(response("deny", blocked));
    expect(calls).toContain("answer m1~12 p1 deny");
  });

  test("a failed answer is reported, not retried", async () => {
    const { calls, handle } = setup(async () => {
      throw new Error("bridge offline");
    });
    await handle(response("allow", blocked));
    await handle(response("allow", blocked));
    expect(calls).toEqual(["dismiss n1", "answer m1~12 p1 allow", "failed m1~12 bridge offline"]);
  });

  test("a tap opens the thread at its approval, unless it is on screen", async () => {
    const { calls, handle } = setup();
    await handle(response(DEFAULT, blocked));
    expect(calls).toEqual(["refresh threads", "open thread m1~12 p1"]);

    const onScreen = setup(undefined, "/thread/m1~12");
    await onScreen.handle(response(DEFAULT, blocked));
    expect(onScreen.calls).toEqual(["refresh threads"]);
  });

  test("a button without an approval id just opens the thread", async () => {
    const { calls, handle } = setup();
    await handle(response("allow", { type: "thread", thread_id: "m1~12", status: "blocked" }));
    expect(calls).toEqual(["refresh threads", "open thread m1~12 null"]);
  });

  test("pane alerts still open the pane; other pushes do nothing", async () => {
    const { calls, handle } = setup();
    await handle(response(DEFAULT, { type: "agent", pane_id: "wR:p2", status: "done" }));
    await handle(response(DEFAULT, { type: "issue" }, "n2"));
    expect(calls).toEqual(["refresh panes", "open pane wR:p2"]);
  });
});
