import { describe, expect, test } from "bun:test";

import { diffLine, diffLines, diffStats, tailLines, ThreadTranscript } from "./thread-transcript";
import type { ThreadApproval, ThreadEvent, ThreadRecord } from "./thread-wire";

function records(events: ThreadEvent[], from = 1): ThreadRecord[] {
  return events.map((event, at) => ({ seq: from + at, time: 0, event }));
}

const approval: ThreadApproval = {
  id: "p1",
  tool: "command",
  title: "make",
  item: "t",
  canAllowForSession: true,
};

describe("ThreadTranscript", () => {
  test("a turn becomes its entries", () => {
    const t = new ThreadTranscript();
    const first = t.apply(
      records([
        { kind: "prompt", text: "fix" },
        { kind: "turnStarted" },
        { kind: "reasoningDelta", item: "r", text: "hm" },
        { kind: "textDelta", item: "a", text: "Hel" },
        { kind: "textDelta", item: "a", text: "lo" },
        { kind: "toolStarted", item: "t", tool: "command", title: "make" },
        { kind: "approvalRequested", approval },
      ]),
    );
    expect(first).toBe(0);
    expect(t.pending).toEqual([approval]);
    expect(t.state).toBe("blocked");
    expect(t.lastSeq).toBe(7);

    expect(t.apply([])).toBe(t.entries.length);

    const more = records(
      [
        { kind: "approvalResolved", id: "p1", decision: "allow" },
        { kind: "toolOutput", item: "t", text: "ok\n" },
        { kind: "toolFinished", item: "t", ok: true },
        { kind: "turnDiff", diff: "+a" },
        { kind: "turnDiff", diff: "+a\n+b" },
        { kind: "text", item: "a", text: "Hello!" },
        { kind: "turnFinished", outcome: "completed" },
      ],
      8,
    );
    // The reply's whole text changed an early entry.
    expect(t.apply(more)).toBe(2);
    expect(t.pending).toEqual([]);
    expect(t.state).toBe("done");
    expect(t.entries).toEqual([
      { kind: "prompt", id: "1", text: "fix" },
      { kind: "reasoning", id: "3", text: "hm" },
      { kind: "reply", id: "4", text: "Hello!" },
      { kind: "tool", id: "6", tool: "command", title: "make", output: "ok\n", ok: true },
      { kind: "approval", id: "7", approval, answer: "allow" },
      { kind: "diff", id: "11", diff: "+a\n+b" },
    ]);
    expect(t.approvalIndex("p1")).toBe(4);

    // Records it already has change nothing, not even the array.
    const entries = t.entries;
    expect(t.apply(more)).toBe(entries.length);
    expect(t.entries).toBe(entries);
  });

  test("only changed entries get new objects", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "prompt", text: "go" },
        { kind: "textDelta", item: "a", text: "x" },
      ]),
    );
    const [prompt, reply] = t.entries;
    t.apply(records([{ kind: "textDelta", item: "a", text: "y" }], 3));
    expect(t.entries[0]).toBe(prompt!);
    expect(t.entries[1]).not.toBe(reply!);
    expect(t.entries[1]).toEqual({ kind: "reply", id: "2", text: "xy" });
  });

  test("a failed turn shows why and items restart each turn", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "textDelta", item: "a", text: "one" },
        { kind: "turnFinished", outcome: "failed", reason: "no network" },
        { kind: "textDelta", item: "a", text: "two" },
        { kind: "turnFinished", outcome: "interrupted" },
        { kind: "exited", code: 2 },
        { kind: "exited", code: 0 },
      ]),
    );
    expect(t.entries).toEqual([
      { kind: "reply", id: "1", text: "one" },
      { kind: "notice", id: "2", tone: "error", text: "no network" },
      { kind: "reply", id: "3", text: "two" },
      { kind: "notice", id: "4", tone: "info", text: "Interrupted" },
      { kind: "notice", id: "5", tone: "warning", text: "The agent exited with code 2." },
    ]);
    expect(t.state).toBe("idle");
  });

  test("tool output appends, a finished output replaces it", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "toolOutput", item: "t", text: "a\n" },
        { kind: "toolStarted", item: "t", tool: "read", title: "x.ts" },
        { kind: "toolOutput", item: "t", text: "b\n" },
      ]),
    );
    expect(t.entries[0]).toMatchObject({ tool: "read", title: "x.ts", output: "a\nb\n", ok: null });
    t.apply(records([{ kind: "toolFinished", item: "t", ok: false, output: "boom" }], 4));
    expect(t.entries[0]).toMatchObject({ output: "boom", ok: false });
  });

  test("a turn diff is replaced within its turn, a new turn adds another", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "turnStarted" },
        { kind: "turnDiff", diff: "+1" },
        { kind: "turnDiff", diff: "+2" },
        { kind: "turnFinished", outcome: "completed" },
        { kind: "turnStarted" },
        { kind: "turnDiff", diff: "+3" },
      ]),
    );
    expect(t.entries.map((e) => (e.kind === "diff" ? e.diff : e.kind))).toEqual(["+2", "+3"]);
  });

  test("files changed replaces the item's changes", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "filesChanged", item: "f", changes: [{ path: "a", change: "add" }] },
        {
          kind: "filesChanged",
          item: "f",
          changes: [
            { path: "a", change: "add" },
            { path: "b", change: "delete", diff: "-x" },
          ],
        },
      ]),
    );
    expect(t.entries).toHaveLength(1);
    expect(t.entries[0]).toMatchObject({ kind: "files", changes: [{ path: "a" }, { path: "b" }] });
  });

  test("a withdrawn approval and the blocked state", () => {
    const second = { ...approval, id: "p2" };
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "turnStarted" },
        { kind: "approvalRequested", approval },
        { kind: "approvalRequested", approval: second },
        { kind: "approvalResolved", id: "p1", decision: null },
      ]),
    );
    expect(t.state).toBe("blocked");
    expect(t.pending.map((a) => a.id)).toEqual(["p2"]);
    expect(t.entries[0]).toMatchObject({ answer: "withdrawn" });
    t.apply(records([{ kind: "approvalResolved", id: "p2", decision: "denyStop" }], 5));
    expect(t.state).toBe("working");
    expect(t.entries[1]).toMatchObject({ answer: "denyStop" });
    // A resolution for an approval older than the records held changes no entry.
    expect(t.apply(records([{ kind: "approvalResolved", id: "old", decision: "allow" }], 6))).toBe(
      2,
    );
  });

  test("usage, title and unknown events add no entries", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "usage", inputTokens: 1, cachedInputTokens: 2, outputTokens: 3 },
        { kind: "title", text: "Fix the build" },
        { kind: "ready", agentSession: "s" },
        { kind: "unknown" },
      ]),
    );
    expect(t.entries).toEqual([]);
    expect(t.title).toBe("Fix the build");
    expect(t.usage).toEqual({ inputTokens: 1, cachedInputTokens: 2, outputTokens: 3 });
    expect(t.lastSeq).toBe(4);
  });

  test("seqs may skip; older and repeated ones are dropped", () => {
    const t = new ThreadTranscript();
    t.apply([
      { seq: 5, time: 0, event: { kind: "prompt", text: "a" } },
      { seq: 9, time: 0, event: { kind: "prompt", text: "b" } },
      { seq: 7, time: 0, event: { kind: "prompt", text: "late" } },
      { seq: 9, time: 0, event: { kind: "prompt", text: "again" } },
    ]);
    expect(t.entries.map((e) => e.id)).toEqual(["5", "9"]);
    expect(t.firstSeq).toBe(5);
    expect(t.lastSeq).toBe(9);
  });

  test("an older page is prepended and merges with the items it started", () => {
    const t = new ThreadTranscript();
    t.apply([
      { seq: 10, time: 0, event: { kind: "textDelta", item: "a", text: "lo" } },
      { seq: 11, time: 0, event: { kind: "approvalRequested", approval } },
    ]);
    const pending = t.pending;
    t.prepend([
      { seq: 3, time: 0, event: { kind: "prompt", text: "hi" } },
      { seq: 4, time: 0, event: { kind: "turnStarted" } },
      { seq: 6, time: 0, event: { kind: "textDelta", item: "a", text: "Hel" } },
      // Already held: ignored.
      { seq: 10, time: 0, event: { kind: "textDelta", item: "a", text: "lo" } },
    ]);
    expect(t.entries).toEqual([
      { kind: "prompt", id: "3", text: "hi" },
      { kind: "reply", id: "6", text: "Hello" },
      { kind: "approval", id: "11", approval, answer: "waiting" },
    ]);
    expect(t.firstSeq).toBe(3);
    expect(t.lastSeq).toBe(11);
    expect(t.pending).toBe(pending);
    expect(t.approvalIndex("p1")).toBe(2);
  });

  test("restart drops records from that seq and rebuilds", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "prompt", text: "a" },
        { kind: "turnStarted" },
        { kind: "textDelta", item: "x", text: "par" },
        { kind: "textDelta", item: "x", text: "tial" },
      ]),
    );
    t.restart(3);
    expect(t.lastSeq).toBe(2);
    expect(t.entries).toEqual([{ kind: "prompt", id: "1", text: "a" }]);
    // The merged text comes back under a new seq.
    t.apply([{ seq: 5, time: 0, event: { kind: "text", item: "x", text: "partial" } }]);
    expect(t.entries[1]).toEqual({ kind: "reply", id: "5", text: "partial" });
    // A restart past what it holds does nothing.
    const entries = t.entries;
    t.restart(99);
    expect(t.entries).toBe(entries);
  });

  test("a snapshot sets state, title and the pending approvals", () => {
    const t = new ThreadTranscript();
    t.apply(records([{ kind: "approvalRequested", approval }]));
    t.setSnapshot({ state: "working", title: "T", pending: [] });
    expect(t.pending).toEqual([]);
    expect(t.state).toBe("working");
    expect(t.title).toBe("T");
    const old = { ...approval, id: "old" };
    t.setSnapshot({ state: "blocked", title: "", pending: [old] });
    expect(t.pending).toEqual([old]);
    expect(t.title).toBe("T");
  });
});

describe("terminal hand-off and issue link (ATUR-10/11)", () => {
  const link = {
    label: "ATUR-11",
    title: "Link",
    url: "https://app.diatur.com/a/projects/b/issues/11",
  };

  test("the snapshot and later events set them; hand-offs leave a notice", () => {
    const t = new ThreadTranscript();
    t.setSnapshot({ state: "idle", title: "", pending: [], terminal: null, link });
    expect(t.link).toEqual(link);
    t.apply(
      records([
        { kind: "handedOff", terminal: "9" },
        { kind: "linked", link: null },
      ]),
    );
    expect(t.terminal).toBe("9");
    expect(t.link).toBeNull();
    expect(t.entries).toEqual([
      { kind: "notice", id: "1", tone: "info", text: "Opened in a terminal" },
    ]);
    t.apply(records([{ kind: "handedOff", terminal: null }], 3));
    expect(t.terminal).toBeNull();
    expect(t.entries.at(-1)).toMatchObject({ text: "Back from the terminal" });
  });

  test("an image is its own entry", () => {
    const t = new ThreadTranscript();
    const hash = "a".repeat(64);
    t.apply(records([{ kind: "image", item: "t1", hash, width: 1280, height: 800 }]));
    expect(t.entries).toEqual([{ kind: "image", id: "1", hash, width: 1280, height: 800 }]);
  });

  test("an older page keeps the live terminal and link", () => {
    const t = new ThreadTranscript();
    t.apply(records([{ kind: "linked", link }], 10));
    t.setSnapshot({ state: "idle", title: "", pending: [], terminal: "9", link });
    t.prepend(records([{ kind: "prompt", text: "go" }], 1));
    expect(t.terminal).toBe("9");
    expect(t.link).toEqual(link);
  });
});

describe("diffs", () => {
  test("lines read by their prefix", () => {
    expect(diffLine("@@ -1 +1 @@")).toBe("hunk");
    expect(diffLine("+++ b/x")).toBe("file");
    expect(diffLine("--- a/x")).toBe("file");
    expect(diffLine("diff --git a/x b/x")).toBe("file");
    expect(diffLine("-x")).toBe("removed");
    expect(diffLine("+x")).toBe("added");
    expect(diffLine(" x")).toBe("context");
    expect(diffLine("")).toBe("context");
  });

  test("lines and stats", () => {
    const diff = "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n+c\n d\n";
    expect(diffLines(diff)).toHaveLength(7);
    expect(diffLines("")).toEqual([]);
    expect(diffStats(diff)).toEqual({ added: 2, removed: 1 });
  });

  test("tail lines", () => {
    expect(tailLines("1\n2\n3\n4\n", 2)).toBe("3\n4");
    expect(tailLines("only", 3)).toBe("only");
  });
});
