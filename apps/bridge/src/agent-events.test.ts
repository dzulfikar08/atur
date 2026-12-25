/**
 * Agent event rules: settle windows, cancellations and session-file detail.
 * The tracker is pure and driven by explicit timestamps; no timers, no herdr.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentStateTracker,
  agentEventsConfigFromEnv,
  cleanAgentTitle,
  readSessionDetail,
  sessionIdFromPath,
  type AgentStatus,
  type TrackedPane,
} from "./agent-events";

function pane(status: AgentStatus, id = "w:p1", agent: string | null = "omp"): TrackedPane {
  return {
    pane_id: id,
    agent,
    agent_status: status,
    cwd: "/srv/acme",
    title: "T",
    session_path: null,
  };
}

describe("AgentStateTracker", () => {
  test("first sighting records status without an event", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    expect(t.observe([pane("done")], 0)).toEqual([]);
    expect(t.observe([pane("done")], 5000)).toEqual([]);
  });

  test("working -> done emits once after the settle window", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    t.observe([pane("working")], 0);
    expect(t.observe([pane("done")], 100)).toEqual([]);
    expect(t.observe([pane("done")], 600)).toEqual([]);
    const out = t.observe([pane("done")], 1100);
    expect(out.map((e) => [e.pane_id, e.status, e.agent, e.cwd])).toEqual([
      ["w:p1", "done", "omp", "/srv/acme"],
    ]);
    expect(t.observe([pane("done")], 9000)).toEqual([]);
    expect(t.observe([pane("idle")], 9500)).toEqual([]);
  });

  test("working -> idle -> working inside the window emits nothing", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    t.observe([pane("working")], 0);
    t.observe([pane("idle")], 100);
    t.observe([pane("working")], 400);
    expect(t.observe([pane("working")], 5000)).toEqual([]);
  });

  test("blocked emits after settle", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    t.observe([pane("working")], 0);
    t.observe([pane("blocked")], 100);
    expect(t.observe([pane("blocked")], 600)).toEqual([]);
    const out = t.observe([pane("blocked")], 1100);
    expect(out.map((e) => e.status)).toEqual(["blocked"]);
    expect(t.observe([pane("blocked")], 9000)).toEqual([]);
  });

  test("blocked -> working inside the window cancels", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    t.observe([pane("working")], 0);
    t.observe([pane("blocked")], 100);
    t.observe([pane("working")], 500);
    expect(t.observe([pane("working")], 5000)).toEqual([]);
  });

  test("done -> idle inside the window cancels (seen at the desk)", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    t.observe([pane("working")], 0);
    t.observe([pane("done")], 100);
    t.observe([pane("idle")], 500);
    expect(t.observe([pane("idle")], 5000)).toEqual([]);
  });

  test("a pane that disappears is forgotten and re-baselined", () => {
    const t = new AgentStateTracker({ settleMs: 1000 });
    t.observe([pane("working")], 0);
    t.observe([pane("done")], 100);
    t.observe([], 200);
    expect(t.observe([pane("done")], 5000)).toEqual([]);
    expect(t.observe([pane("done")], 9000)).toEqual([]);
  });

  test("panes without an agent are ignored", () => {
    const t = new AgentStateTracker({ settleMs: 0 });
    t.observe([pane("working", "w:p2", null)], 0);
    t.observe([pane("done", "w:p2", null)], 10);
    expect(t.observe([pane("done", "w:p2", null)], 20)).toEqual([]);
  });
});

describe("sessionIdFromPath", () => {
  test("takes the part after the timestamp, without the extension", () => {
    expect(sessionIdFromPath("/s/2026-09-01T14-13-16-934Z_01a05d51-3006.jsonl")).toBe(
      "01a05d51-3006",
    );
    expect(sessionIdFromPath("/s/plain.jsonl")).toBe("plain");
    expect(sessionIdFromPath(null)).toBeNull();
  });
});

describe("cleanAgentTitle", () => {
  test("strips the omp prefix with spinner or >", () => {
    expect(cleanAgentTitle("π ⠋ 🔔 PANE: Native app")).toBe("🔔 PANE: Native app");
    expect(cleanAgentTitle("π > 🏪 STORE: Register")).toBe("🏪 STORE: Register");
  });

  test("leaves other titles trimmed, empty becomes null", () => {
    expect(cleanAgentTitle("  zsh  ")).toBe("zsh");
    expect(cleanAgentTitle("π")).toBeNull();
    expect(cleanAgentTitle("   ")).toBeNull();
    expect(cleanAgentTitle(null)).toBeNull();
  });
});

describe("agentEventsConfigFromEnv", () => {
  test("disabled without a token; url defaults and loses trailing slashes", () => {
    expect(agentEventsConfigFromEnv({})).toBeNull();
    expect(agentEventsConfigFromEnv({ BRIDGE_TOKEN: "t" })).toEqual({
      url: "https://app.diatur.com",
      token: "t",
    });
    expect(agentEventsConfigFromEnv({ BRIDGE_TOKEN: "t", ATUR_URL: "http://x.test//" })?.url).toBe(
      "http://x.test",
    );
  });
});

describe("readSessionDetail", () => {
  let dir: string | null = null;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  async function session(lines: unknown[] | string): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "agent-events-"));
    const path = join(dir, "s.jsonl");
    const body =
      typeof lines === "string" ? lines : lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
    await writeFile(path, body);
    return path;
  }

  const assistant = (content: unknown[]) => ({
    type: "message",
    message: { role: "assistant", content },
  });

  test("blocked returns the newest ask question", async () => {
    const path = await session([
      assistant([
        {
          type: "toolCall",
          id: "1",
          name: "ask",
          arguments: { questions: [{ question: "Old?" }] },
        },
      ]),
      { type: "message", message: { role: "toolResult", content: [] } },
      assistant([
        { type: "thinking", thinking: "hm" },
        {
          type: "toolCall",
          id: "2",
          name: "ask",
          arguments: { questions: [{ question: "Which\n  branch   to use?" }] },
        },
      ]),
    ]);
    expect(await readSessionDetail(path, "blocked")).toBe("Which branch to use?");
  });

  test("done returns the last assistant text, truncated to 180 chars", async () => {
    const path = await session([
      assistant([{ type: "text", text: "earlier" }]),
      assistant([{ type: "text", text: "x".repeat(400) }]),
    ]);
    const detail = await readSessionDetail(path, "done");
    expect(detail).toBe(`${"x".repeat(179)}…`);
  });

  test("garbage or missing file yields null", async () => {
    expect(await readSessionDetail(await session("not json\n{broken"), "done")).toBeNull();
    expect(await readSessionDetail("/nonexistent/agent-events.jsonl", "blocked")).toBeNull();
  });
});

describe("AgentEventWatcher delivery", () => {
  test("with a relay, events go to it and nothing is POSTed", async () => {
    const { AgentEventWatcher } = await import("./agent-events");
    const sent: unknown[] = [];
    let fetched = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetched++;
      return Promise.reject(new Error("no HTTP expected"));
    }) as unknown as typeof fetch;
    let status: "working" | "done" = "working";
    const backend = {
      pollPanes: async () => [
        {
          id: "p1",
          workspaceId: "w",
          workspaceLabel: "w",
          tabId: "t",
          cwd: "/repo",
          title: "t",
          agent: "claude",
          agentStatus: status,
          agentSessionPath: null,
          revision: 0,
        },
      ],
    } as unknown as import("./backend").PaneBackend;
    const watcher = new AgentEventWatcher(null, backend, {
      pollMs: 10,
      settleMs: 0,
      relay: { sendEvent: (e) => (sent.push(e), true) },
    });
    try {
      watcher.start();
      await Bun.sleep(60);
      status = "done";
      const end = Date.now() + 2_000;
      while (sent.length === 0 && Date.now() < end) await Bun.sleep(10);
    } finally {
      watcher.stop();
      globalThis.fetch = realFetch;
    }
    expect(fetched).toBe(0);
    expect(sent[0]).toMatchObject({ pane_id: "p1", status: "done", agent: "claude", cwd: "/repo" });
  });
});

describe("thread events", () => {
  const question = (id: string, text: string) => ({
    id,
    questions: [
      {
        header: "Database",
        text,
        options: [{ label: "SQLite", description: "" }],
        multiSelect: false,
        allowText: true,
      },
    ],
  });
  const info = (
    pending: { id: string; title: string }[],
    pendingQuestions: ReturnType<typeof question>[] = [],
  ) => ({
    agent: "codex" as const,
    title: "Fix the build",
    state: "blocked" as const,
    model: null,
    agentSession: null,
    pending: pending.map((p) => ({ ...p, tool: "command" as const, canAllowForSession: true })),
    terminal: null,
    link: null,
    settings: null,
    queue: { prompts: [], paused: false },
    pendingQuestions,
    background: { count: 0, tasks: [] },
    held: null,
  });

  test("a blocked thread names its first pending approval; done carries none", async () => {
    const { threadEvent } = await import("./agent-events");
    const threads = {
      threadInfo: async () =>
        info([
          { id: "ap-1", title: "cargo test" },
          { id: "ap-2", title: "rm x" },
        ]),
    } as unknown as import("./backend").ThreadBackend;
    const t = { pane_id: "20", agent: "thread", cwd: null, title: null, session_path: null };
    expect(await threadEvent(threads, { ...t, status: "blocked" })).toEqual({
      type: "thread",
      thread_id: "20",
      status: "blocked",
      agent: "codex",
      title: "Fix the build",
      approval_id: "ap-1",
      approval_title: "cargo test",
    });
    // No history here: the done event still goes out, without the turn's seq.
    expect(await threadEvent(threads, { ...t, status: "done" })).toMatchObject({
      status: "done",
      approval_id: null,
      approval_title: null,
      turn_seq: null,
    });
    const answered = {
      threadInfo: async () => info([]),
    } as unknown as import("./backend").ThreadBackend;
    expect(await threadEvent(answered, { ...t, status: "blocked" })).toBeNull();
  });

  test("a blocked thread with only a question waiting carries its text, no approval id", async () => {
    const { threadEvent } = await import("./agent-events");
    const long = `Which   database\nshould it use? ${"x".repeat(400)}`;
    const threads = {
      threadInfo: async () => info([], [question("q1", long), question("q2", "Later")]),
    } as unknown as import("./backend").ThreadBackend;
    const t = { pane_id: "20", agent: "thread", cwd: null, title: null, session_path: null };
    const event = await threadEvent(threads, { ...t, status: "blocked" });
    expect(event).toMatchObject({
      type: "thread",
      thread_id: "20",
      status: "blocked",
      approval_id: null,
      approval_title: null,
      question_id: "q1",
    });
    expect(event?.question_text?.startsWith("Which database should it use? xxx")).toBe(true);
    expect([...(event?.question_text ?? "")]).toHaveLength(300);
    expect(event?.question_text?.endsWith("…")).toBe(true);
    // An approval waiting too comes first, and the event names no question.
    const both = {
      threadInfo: async () =>
        info([{ id: "ap-1", title: "cargo test" }], [question("q1", "Which?")]),
    } as unknown as import("./backend").ThreadBackend;
    const first = await threadEvent(both, { ...t, status: "blocked" });
    expect(first).toMatchObject({ approval_id: "ap-1" });
    expect(first).not.toHaveProperty("question_id");
    // Done events never name a question.
    expect(await threadEvent(threads, { ...t, status: "done" })).not.toHaveProperty("question_id");
  });

  test("a thread that stays blocked pushes the next question once, as for approvals", async () => {
    const { AgentEventWatcher } = await import("./agent-events");
    const sent: { approval_id: string | null; question_id?: string | null }[] = [];
    let state: "working" | "blocked" = "working";
    let revision = "1";
    let current = info([], [question("q1", "Which database?")]);
    const backend = {
      pollPanes: async () => [],
      threads: {
        pollThreads: async () => ({ revision, threads: [{ id: "20", state }] }),
        threadInfo: async () => current,
      },
    } as unknown as import("./backend").PaneBackend;
    const watcher = new AgentEventWatcher(null, backend, {
      pollMs: 10,
      settleMs: 0,
      relay: { sendEvent: (e) => (sent.push(e as (typeof sent)[number]), true) },
    });
    const until = async (f: () => boolean) => {
      const end = Date.now() + 2_000;
      while (!f() && Date.now() < end) await Bun.sleep(10);
    };
    try {
      watcher.start();
      await Bun.sleep(50);
      state = "blocked";
      revision = "2";
      await until(() => sent.length >= 1);
      // q1 answered, an approval now waits: pushed once.
      current = info([{ id: "ap-1", title: "cargo test" }]);
      revision = "3";
      await until(() => sent.length >= 2);
      // The approval answered, q2 waits.
      current = info([], [question("q2", "Which port?")]);
      revision = "4";
      await until(() => sent.length >= 3);
      revision = "5";
      await Bun.sleep(80);
    } finally {
      watcher.stop();
    }
    expect(sent.map((e) => e.question_id ?? e.approval_id)).toEqual(["q1", "ap-1", "q2"]);
  });

  test("done names the finished turn's last record, not a newer prompt's", async () => {
    const { threadEvent } = await import("./agent-events");
    const asked: unknown[][] = [];
    const threads = {
      threadInfo: async () => info([]),
      threadHistory: async (...args: unknown[]) => {
        asked.push(args);
        return {
          records: [
            { seq: 7, time: 0, event: { kind: "text", item: "m", text: "done" } },
            { seq: 9, time: 0, event: { kind: "turnFinished", outcome: "completed" } },
            { seq: 10, time: 0, event: { kind: "prompt", text: "next" } },
            { seq: 11, time: 0, event: { kind: "turnStarted" } },
          ],
          moreBefore: true,
        };
      },
    } as unknown as import("./backend").ThreadBackend;
    const t = { pane_id: "20", agent: "thread", cwd: null, title: null, session_path: null };
    expect(await threadEvent(threads, { ...t, status: "done" })).toMatchObject({ turn_seq: 9 });
    expect(asked).toEqual([["20", Number.MAX_SAFE_INTEGER, 64]]);
    // Blocked events don't read history.
    await threadEvent(
      { ...threads, threadInfo: async () => info([{ id: "a", title: "x" }]) },
      { ...t, status: "blocked" },
    );
    expect(asked).toHaveLength(1);
  });

  test("the watcher sends thread transitions over the relay, apart from panes", async () => {
    const { AgentEventWatcher } = await import("./agent-events");
    const sent: unknown[] = [];
    let state: "working" | "blocked" = "working";
    const backend = {
      pollPanes: async () => [],
      threads: {
        pollThreads: async () => ({ revision: "1", threads: [{ id: "20", state }] }),
        threadInfo: async () => info([{ id: "ap-1", title: "cargo test" }]),
      },
    } as unknown as import("./backend").PaneBackend;
    const watcher = new AgentEventWatcher(null, backend, {
      pollMs: 10,
      settleMs: 0,
      relay: { sendEvent: (e) => (sent.push(e), true) },
    });
    try {
      watcher.start();
      await Bun.sleep(60);
      state = "blocked";
      const end = Date.now() + 2_000;
      while (sent.length === 0 && Date.now() < end) await Bun.sleep(10);
    } finally {
      watcher.stop();
    }
    expect(sent).toEqual([
      {
        type: "thread",
        thread_id: "20",
        status: "blocked",
        agent: "codex",
        title: "Fix the build",
        approval_id: "ap-1",
        approval_title: "cargo test",
      },
    ]);
  });

  test("a thread that stays blocked pushes each new approval once, looking only after a change", async () => {
    const { AgentEventWatcher } = await import("./agent-events");
    const sent: { approval_id: string | null }[] = [];
    let state: "working" | "blocked" = "working";
    let revision = "1";
    let pending = [{ id: "ap-1", title: "cargo test" }];
    let infos = 0;
    const backend = {
      pollPanes: async () => [],
      threads: {
        pollThreads: async () => ({ revision, threads: [{ id: "20", state }] }),
        threadInfo: async () => {
          infos++;
          return info(pending);
        },
      },
    } as unknown as import("./backend").PaneBackend;
    const watcher = new AgentEventWatcher(null, backend, {
      pollMs: 10,
      settleMs: 0,
      relay: { sendEvent: (e) => (sent.push(e as { approval_id: string | null }), true) },
    });
    const until = async (f: () => boolean) => {
      const end = Date.now() + 2_000;
      while (!f() && Date.now() < end) await Bun.sleep(10);
    };
    try {
      watcher.start();
      await Bun.sleep(50);
      state = "blocked";
      revision = "2";
      await until(() => sent.length >= 1);
      // Unchanged revision: no channel is opened, nothing is pushed again.
      await Bun.sleep(80);
      const looked = infos;
      await Bun.sleep(80);
      expect(infos).toBe(looked);
      // ap-1 answered, ap-2 already waiting: still blocked, the revision moved.
      pending = [{ id: "ap-2", title: "rm x" }];
      revision = "3";
      await until(() => sent.length >= 2);
      // Another change with the same approval pushes nothing new.
      revision = "4";
      await Bun.sleep(80);
    } finally {
      watcher.stop();
    }
    expect(sent.map((e) => e.approval_id)).toEqual(["ap-1", "ap-2"]);
  });
});
