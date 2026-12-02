import { describe, expect, test } from "bun:test";

import { MAX_ATTEMPTS, ThreadStreamSession } from "./thread-stream-state";
import type { ThreadEvent, ThreadFrame, ThreadInfo, ThreadRecord } from "./thread-wire";

const info: ThreadInfo = {
  agent: "codex",
  title: "Fix",
  state: "working",
  model: null,
  agentSession: null,
  pending: [],
  terminal: null,
  link: null,
};

function rec(seq: number, event: ThreadEvent): ThreadRecord {
  return { seq, time: 0, event };
}

function opened(records: ThreadRecord[], extra: Partial<ThreadFrame & { type: "opened" }> = {}) {
  return {
    type: "opened",
    info,
    records,
    moreBefore: false,
    restart: null,
    ...extra,
  } as ThreadFrame;
}

function path(s: ThreadStreamSession): URLSearchParams {
  return new URLSearchParams(s.connect().split("?")[1]);
}

describe("ThreadStreamSession", () => {
  test("first connect has no `after`; opened fills the transcript", () => {
    const s = new ThreadStreamSession("m1~12");
    s.start();
    expect(path(s).get("thread")).toBe("m1~12");
    expect(path(s).has("after")).toBe(false);
    expect(s.status).toBe("connecting");
    expect(s.frame(opened([rec(1, { kind: "prompt", text: "go" })], { moreBefore: true }))).toBe(
      "now",
    );
    expect(s.status).toBe("connected");
    expect(s.moreBefore).toBe(true);
    expect(s.transcript.entries).toHaveLength(1);
    expect(s.frame({ type: "records", records: [rec(2, { kind: "turnStarted" })] })).toBe("soon");
    expect(s.frame({ type: "pong" })).toBe("none");
  });

  test("a resume asks for records after the last seq and applies restart", () => {
    const s = new ThreadStreamSession("t");
    s.start();
    s.connect();
    s.frame(
      opened(
        [
          rec(1, { kind: "prompt", text: "go" }),
          rec(2, { kind: "textDelta", item: "a", text: "par" }),
          rec(3, { kind: "textDelta", item: "a", text: "tial" }),
        ],
        { moreBefore: true },
      ),
    );
    // The bridge lost its server: error, then the socket closes (1011, no `closed` frame).
    expect(s.frame({ type: "error", message: "server gone" })).toBe("now");
    expect(s.error).toBe("server gone");
    expect(s.socketClosed()).toBe(1000);
    expect(s.status).toBe("reconnecting");
    expect(path(s).get("after")).toBe("3");
    expect(s.status).toBe("reconnecting");
    // Meanwhile the deltas were merged into one record: drop from 2, take the merged text.
    s.frame(
      opened([rec(5, { kind: "text", item: "a", text: "partial" })], {
        restart: 2,
        moreBefore: false,
      }),
    );
    expect(s.transcript.entries).toEqual([
      { kind: "prompt", id: "1", text: "go" },
      { kind: "reply", id: "5", text: "partial" },
    ]);
    expect(s.error).toBeNull();
    expect(s.status).toBe("connected");
    // The resumed frame's moreBefore is about its tail, not the top of the thread.
    expect(s.moreBefore).toBe(true);
    expect(path(s).get("after")).toBe("5");
  });

  test("closed is final; retry starts again", () => {
    const s = new ThreadStreamSession("t");
    s.start();
    s.connect();
    s.frame(opened([rec(1, { kind: "prompt", text: "go" })]));
    s.frame({ type: "closed", reason: "agent exited" });
    expect(s.status).toBe("closed");
    expect(s.closedReason).toBe("agent exited");
    expect(s.socketClosed()).toBeNull();
    expect(s.status).toBe("closed");
    s.start();
    expect(s.closedReason).toBeNull();
    expect(path(s).get("after")).toBe("1");
    // It holds records, so this is a reconnect.
    expect(s.status).toBe("reconnecting");
  });

  test("backs off up to the attempt limit, and only `opened` resets it", () => {
    const s = new ThreadStreamSession("t");
    s.start();
    s.connect();
    const delays: (number | null)[] = [];
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      // An error before `opened` does not count as reaching the thread.
      s.frame({ type: "error", message: "no such thread" });
      const delay = s.socketClosed();
      delays.push(delay);
      if (delay !== null) s.connect();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, null]);
    expect(s.status).toBe("unreachable");

    const t = new ThreadStreamSession("t");
    t.start();
    t.connect();
    t.socketClosed();
    t.socketClosed();
    t.frame(opened([]));
    expect(t.socketClosed()).toBe(1000);
  });

  test("older pages prepend; an empty page ends paging", () => {
    const s = new ThreadStreamSession("t");
    s.start();
    s.connect();
    s.frame(opened([rec(10, { kind: "prompt", text: "b" })], { moreBefore: true }));
    s.older({ records: [rec(4, { kind: "prompt", text: "a" })], moreBefore: true });
    expect(s.transcript.entries.map((e) => e.id)).toEqual(["4", "10"]);
    expect(s.moreBefore).toBe(true);
    s.older({ records: [], moreBefore: true });
    expect(s.moreBefore).toBe(false);
  });
});
