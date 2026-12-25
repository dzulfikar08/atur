import { describe, expect, test } from "bun:test";

import {
  diffLine,
  diffLines,
  diffStats,
  lastPlanId,
  screenEntries,
  tailLines,
  ThreadTranscript,
  visibleRecords,
} from "./thread-transcript";
import type {
  ThreadApproval,
  ThreadEvent,
  ThreadQuestionRequest,
  ThreadRecord,
} from "./thread-wire";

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
      // The allowed approval folds into its tool's row.
      {
        kind: "tool",
        id: "6",
        tool: "command",
        title: "make",
        output: "ok\n",
        ok: true,
        approval: "allow",
      },
      { kind: "approval", id: "7", approval, answer: "allow", folded: true },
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

const question: ThreadQuestionRequest = {
  id: "q1",
  questions: [
    {
      header: "Theme",
      text: "Light or dark?",
      options: [
        { label: "Light", description: "" },
        { label: "Dark", description: "" },
      ],
      multiSelect: false,
      allowText: false,
    },
  ],
};

describe("questions", () => {
  test("a question blocks, waits and stays as a small entry once answered", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "prompt", text: "ask me" },
        { kind: "turnStarted" },
        { kind: "questionRequested", question },
      ]),
    );
    expect(t.state).toBe("blocked");
    expect(t.questions).toEqual([question]);
    expect(t.entries[1]).toEqual({ kind: "question", id: "3", question, reply: "waiting" });
    // Answered on the computer: gone from the phone's waiting questions too.
    t.apply(records([{ kind: "questionResolved", id: "q1", answered: true }], 4));
    expect(t.questions).toEqual([]);
    expect(t.state).toBe("working");
    expect(t.entries[1]).toMatchObject({ reply: "answered" });
    t.apply(
      records(
        [
          { kind: "questionRequested", question: { ...question, id: "q2" } },
          { kind: "questionResolved", id: "q2", answered: false },
        ],
        5,
      ),
    );
    expect(t.entries[2]).toMatchObject({ reply: "skipped" });
  });

  test("a turn that ends with a question waiting stays blocked", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "turnStarted" },
        { kind: "questionRequested", question },
        { kind: "turnFinished", outcome: "completed" },
      ]),
    );
    expect(t.state).toBe("blocked");
  });

  test("questions, queue, background and held from the snapshot survive an older page", () => {
    const t = new ThreadTranscript();
    t.apply(records([{ kind: "textDelta", item: "a", text: "x" }], 10));
    const queue = { prompts: [{ id: "1", text: "later", images: [] }], paused: false };
    const background = { count: 1, tasks: [{ id: "b", tool: "command" as const, title: "dev" }] };
    const held = { reason: "turns" as const, waiting: 2 };
    const settings = {
      model: "opus",
      effort: null,
      fast: false,
      access: "ask" as const,
      plan: true,
    };
    t.setSnapshot({
      state: "blocked",
      title: "",
      pending: [],
      pendingQuestions: [question],
      queue,
      background,
      held,
      settings,
    });
    expect(t.questions).toEqual([question]);
    // Events after the snapshot update them.
    const queue2 = { prompts: [], paused: true };
    t.apply(records([{ kind: "queue", queue: queue2 }], 11));
    expect(t.queue).toEqual(queue2);
    const questions = t.questions;
    t.prepend(
      records(
        [
          { kind: "prompt", text: "go" },
          // Older than the snapshot: the snapshot wins.
          { kind: "background", background: { count: 0, tasks: [] } },
          { kind: "held", held: null },
        ],
        1,
      ),
    );
    expect(t.entries[0]).toMatchObject({ kind: "prompt", text: "go" });
    expect(t.questions).toBe(questions);
    expect(t.queue).toEqual(queue2);
    expect(t.background).toEqual(background);
    expect(t.held).toEqual(held);
    expect(t.settings).toEqual(settings);
    expect(t.state).toBe("blocked");
    // A question the computer answered after the snapshot goes, page or not.
    t.apply(records([{ kind: "questionResolved", id: "q1", answered: true }], 12));
    expect(t.questions).toEqual([]);
    t.prepend(records([{ kind: "prompt", text: "first" }], 0));
    expect(t.questions).toEqual([]);
  });
});

describe("rewind", () => {
  const turn = (text: string): ThreadEvent[] => [
    { kind: "prompt", text },
    { kind: "turnStarted" },
    { kind: "textDelta", item: "a", text: `re ${text}` },
    { kind: "turnFinished", outcome: "completed" },
  ];

  test("hides the records from the prompt on, live", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        ...turn("one"),
        { kind: "checkpoint", prompt: 1, files: true, rewind: true, fork: false },
        ...turn("two"),
        { kind: "checkpoint", prompt: 6, files: false, rewind: true, fork: false },
      ]),
    );
    expect(t.checkpoint(6)).toMatchObject({ rewind: true });
    const first = t.apply(records([{ kind: "rewound", to: 6, files: false }], 11));
    expect(first).toBe(0);
    expect(
      t.entries.map((e) => (e.kind === "notice" ? "notice" : (e as { text: string }).text)),
    ).toEqual(["one", "re one", "notice"]);
    // What was hidden can't be gone back to any more.
    expect(t.checkpoint(6)).toBeNull();
    expect(t.checkpoint(1)).toMatchObject({ files: true });
    // Later records add as usual.
    t.apply(records(turn("three"), 12));
    expect(t.entries.map((e) => e.id)).toEqual(["1", "3", "11", "12", "14"]);
  });

  test("holds when an older page brings records it hides", () => {
    const t = new ThreadTranscript();
    // Held: the second turn's tail and the rewind.
    t.apply(records([{ kind: "textDelta", item: "a", text: "tail" }], 7));
    t.apply(records([{ kind: "rewound", to: 5, files: true }], 11));
    expect(t.entries.map((e) => e.kind)).toEqual(["notice"]);
    t.prepend(records([...turn("one"), ...turn("two")]));
    expect(t.entries.map((e) => e.id)).toEqual(["1", "3", "11"]);
    expect(t.entries.at(-1)).toMatchObject({ text: expect.stringContaining("Files restored") });
  });

  test("a restart that drops the rewind shows the records again", () => {
    const t = new ThreadTranscript();
    t.apply(records([...turn("one"), ...turn("two"), { kind: "rewound", to: 5, files: false }]));
    expect(t.entries.map((e) => e.id)).toEqual(["1", "3", "9"]);
    t.restart(9);
    expect(t.entries.map((e) => e.id)).toEqual(["1", "3", "5", "7"]);
    // And the stream's replacement records hide them again.
    t.apply(records([{ kind: "rewound", to: 5, files: false }], 10));
    expect(t.entries.map((e) => e.id)).toEqual(["1", "3", "10"]);
  });

  test("visibleRecords keeps the rewind's own record", () => {
    const all = records([...turn("one"), { kind: "rewound", to: 2, files: false }]);
    expect(visibleRecords(all).map((r) => r.seq)).toEqual([1, 5]);
    const none = records(turn("one"));
    expect(visibleRecords(none)).toBe(none);
  });
});

describe("approvals on screen", () => {
  test("an approval allowed before its tool shows folds once the tool starts", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "approvalRequested", approval },
        { kind: "approvalResolved", id: "p1", decision: "allowSession" },
        { kind: "toolStarted", item: "t", tool: "command", title: "make" },
      ]),
    );
    expect(t.entries).toEqual([
      { kind: "approval", id: "1", approval, answer: "allowSession", folded: true },
      {
        kind: "tool",
        id: "3",
        tool: "command",
        title: "make",
        output: "",
        ok: null,
        approval: "allowSession",
      },
    ]);
  });

  test("a denied approval stays its own row", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "toolStarted", item: "t", tool: "command", title: "make" },
        { kind: "approvalRequested", approval },
        { kind: "approvalResolved", id: "p1", decision: "deny" },
      ]),
    );
    expect(t.entries[1]).toEqual({ kind: "approval", id: "2", approval, answer: "deny" });
    expect(t.entries[0]).not.toHaveProperty("approval");
  });

  test("the screen leaves out folded approvals and what the bar and card show", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "toolStarted", item: "t", tool: "command", title: "make" },
        { kind: "approvalRequested", approval },
        { kind: "questionRequested", question },
      ]),
    );
    const none = screenEntries(t.entries, { approval: null, questions: new Set() });
    expect(none).toBe(t.entries);
    const shown = screenEntries(t.entries, { approval: "p1", questions: new Set(["q1"]) });
    expect(shown.map((e) => e.kind)).toEqual(["tool"]);
    t.apply(
      records(
        [
          { kind: "approvalResolved", id: "p1", decision: "allow" },
          { kind: "questionResolved", id: "q1", answered: true },
        ],
        4,
      ),
    );
    // Answered: the question stays as a small entry, the approval folds into the tool row.
    expect(
      screenEntries(t.entries, { approval: null, questions: new Set(["q1"]) }).map((e) => e.kind),
    ).toEqual(["tool", "question"]);
  });
});

describe("plans, notices and prompts from elsewhere", () => {
  test("a plan is replaced per item; the newest is the one to carry out", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "planProposed", item: "p", text: "1. a" },
        { kind: "planProposed", item: "p", text: "1. a\n2. b" },
        { kind: "turnFinished", outcome: "completed" },
        { kind: "planProposed", item: "p", text: "again" },
      ]),
    );
    expect(t.entries).toEqual([
      { kind: "plan", id: "1", item: "p", text: "1. a\n2. b" },
      { kind: "plan", id: "4", item: "p", text: "again" },
    ]);
    expect(lastPlanId(t.entries)).toBe("4");
    expect(lastPlanId([])).toBeNull();
  });

  test("compacted, usage limit (once until the user writes), delegated and configured", () => {
    const t = new ThreadTranscript();
    t.apply(
      records([
        { kind: "compacted", automatic: true, tokensBefore: 100 },
        { kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 50 },
        { kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 50 },
        { kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 0 },
        { kind: "delegated", thread: { id: "77", title: "Child" } },
        {
          kind: "configured",
          settings: { model: "opus", effort: "high", fast: true, access: "ask", plan: true },
        },
        { kind: "prompt", text: "again" },
        { kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 50 },
      ]),
    );
    expect(t.entries.map((e) => e.kind)).toEqual([
      "notice",
      "limit",
      "delegated",
      "notice",
      "prompt",
      "limit",
    ]);
    expect(t.entries[3]).toMatchObject({ text: "Now using opus · high · fast · plan mode" });
    expect(t.settings?.plan).toBe(true);
  });

  test("background, held and pull requests follow their events", () => {
    const t = new ThreadTranscript();
    const pr = {
      number: 3,
      url: "https://github.com/o/r/pull/3",
      watch: false,
      repository: "github.com/o/r",
    };
    t.apply(
      records([
        { kind: "background", background: { count: 2, tasks: [] } },
        { kind: "held", held: { reason: "stopped", waiting: 1 } },
        { kind: "pullRequests", pullRequests: [pr] },
      ]),
    );
    expect(t.background.count).toBe(2);
    expect(t.held).toEqual({ reason: "stopped", waiting: 1 });
    expect(t.pullRequests).toEqual([pr]);
    t.apply(records([{ kind: "exited", code: 0 }], 4));
    expect(t.background.count).toBe(0);
    expect(t.entries).toEqual([]);
  });

  test("a prompt keeps its images, steer and origin", () => {
    const t = new ThreadTranscript();
    const from = { origin: "task" as const, threads: [{ id: "4", title: "Parent" }] };
    t.apply(records([{ kind: "prompt", text: "do it", steer: true, from }]));
    expect(t.entries[0]).toEqual({ kind: "prompt", id: "1", text: "do it", steer: true, from });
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
