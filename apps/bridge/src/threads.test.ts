/**
 * Thread routes' input checks and error mapping over a stub backend; the
 * Atur Terminal side of the same routes runs in backend-muxy.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { InputError, PaneGoneError, type PaneBackend, type ThreadBackend } from "./backend";
import { MuxyServerError } from "./muxy-client";
import { MAX_UNACKED_BUFFER, ThreadHub, handleThreads, threadSocketData } from "./threads";

function stub(overrides: Partial<ThreadBackend> = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const threads = {
    listThreads: async () => ({ supported: true, threads: [], projects: [], agents: [] }),
    startThread: async (opts: unknown) => {
      calls.push(["start", opts]);
      return { id: "5" };
    },
    threadHistory: async (...args: unknown[]) => {
      calls.push(["history", ...args]);
      return { records: [], moreBefore: false };
    },
    promptThread: record("prompt"),
    interruptThread: record("interrupt"),
    answerThread: record("answer"),
    setThreadLink: record("link"),
    threadImage: async (...args: unknown[]) => {
      calls.push(["image", ...args]);
      return new TextEncoder().encode("RIFFwebp");
    },
    ...overrides,
  } as unknown as ThreadBackend;
  return { backend: { threads } as unknown as PaneBackend, calls };
}

async function call(backend: PaneBackend, path: string, init?: RequestInit) {
  const url = new URL(`http://bridge${path}`);
  const res = await handleThreads(new Request(url.href, init), url, backend);
  return res && { status: res.status, body: (await res.json()) as unknown };
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

describe("thread routes", () => {
  test("an image is served as WebP after its hash is checked", async () => {
    const { backend, calls } = stub();
    const hash = "a".repeat(64);
    const url = new URL(`http://bridge/threads/5/images/${hash}?thumbnail=1`);
    const res = await handleThreads(new Request(url.href), url, backend);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toBe("image/webp");
    expect(await res?.text()).toBe("RIFFwebp");
    expect(calls).toEqual([["image", "5", hash, true]]);
    expect(await call(backend, `/threads/5/images/${"A".repeat(64)}`)).toMatchObject({
      status: 400,
    });
    expect(await call(backend, `/threads/x/images/${hash}`)).toMatchObject({ status: 404 });
    expect(await call(backend, `/threads/5/images/${hash}`, post({}))).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("worktree start: project and worktree checked, never falls back to a plain start", async () => {
    const project = "a".repeat(32);
    const started = { thread: { id: "6" }, worktree: { branch: "atur-auto-x" } };
    const { backend, calls } = stub({
      startThreadInWorktree: async (...args: unknown[]) => {
        calls.push(["worktree", ...args.slice(0, 2)]);
        return started as never;
      },
    });
    const ok = {
      agent: "claude",
      access: "full",
      prompt: "Update deps",
      project,
      worktree: { base_ref: "main", from_origin: true, name: "Deps" },
    };
    expect(await call(backend, "/threads/worktree", post(ok))).toEqual({
      status: 201,
      body: started,
    });
    expect(calls).toEqual([
      [
        "worktree",
        {
          agent: "claude",
          access: "full",
          prompt: "Update deps",
          project,
          model: undefined,
        },
        { baseRef: "main", fromOrigin: true, name: "Deps" },
      ],
    ]);
    for (const bad of [
      { ...ok, project: undefined },
      { ...ok, worktree: undefined },
      { ...ok, worktree: { base_ref: "-b" } },
      { ...ok, worktree: { base_ref: "main && id" } },
    ]) {
      expect(await call(backend, "/threads/worktree", post(bad))).toMatchObject({ status: 400 });
    }
    expect(calls).toHaveLength(1);
    // A backend that can't: 501, and no plain start either.
    const plain = stub();
    expect(await call(plain.backend, "/threads/worktree", post(ok))).toMatchObject({
      status: 501,
    });
    expect(plain.calls).toEqual([]);
  });

  test("other paths are not thread routes", async () => {
    const { backend } = stub();
    expect(await call(backend, "/panes")).toBeNull();
    expect(await call(backend, "/threads/5/other", post({}))).toBeNull();
    expect(await call(backend, "/threads/5/prompt")).toBeNull();
  });

  test("a backend without threads lists none and refuses the rest with 501", async () => {
    const backend = {} as PaneBackend;
    expect(await call(backend, "/threads")).toEqual({
      status: 200,
      body: { supported: false, threads: [], projects: [], agents: [] },
    });
    expect(await call(backend, "/threads/5/interrupt", post({}))).toMatchObject({ status: 501 });
    const sent: string[] = [];
    const closes: number[] = [];
    const data = threadSocketData(new URL("http://bridge/thread?session=5"));
    if (typeof data === "string") throw new Error(data);
    await new ThreadHub(backend).open({
      data,
      send: (t) => sent.push(t),
      close: (code) => closes.push(code ?? 0),
    });
    expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({ type: "error" });
    expect(closes).toEqual([1008]);
  });

  test("start validates agent, access, prompt and project before the backend", async () => {
    const { backend, calls } = stub();
    const ok = { agent: "codex", access: "ask", prompt: "Fix it" };
    expect(await call(backend, "/threads", post(ok))).toEqual({
      status: 201,
      body: { thread: { id: "5" } },
    });
    expect(calls).toEqual([
      [
        "start",
        { agent: "codex", access: "ask", prompt: "Fix it", project: undefined, model: undefined },
      ],
    ]);
    for (const bad of [
      { ...ok, agent: "other" },
      { ...ok, agent: "toString" },
      { ...ok, access: "all" },
      { ...ok, prompt: "" },
      { ...ok, project: "Home" },
      // What an older Worker would send for a worktree automation (rollback guard).
      { ...ok, project: `wt:${"a".repeat(32)}` },
      { ...ok, model: 5 },
    ]) {
      expect(await call(backend, "/threads", post(bad))).toMatchObject({ status: 400 });
    }
    expect(await call(backend, "/threads", { method: "POST", body: "{" })).toMatchObject({
      status: 400,
    });
    expect(calls).toHaveLength(1);
  });

  test("history defaults to the newest page and caps max at 512", async () => {
    const { backend, calls } = stub();
    await call(backend, "/threads/5/history");
    await call(backend, "/threads/5/history?before=30&max=9999");
    expect(calls).toEqual([
      ["history", "5", Number.MAX_SAFE_INTEGER, 100],
      ["history", "5", 30, 512],
    ]);
    expect(await call(backend, "/threads/5/history?max=0")).toMatchObject({ status: 400 });
    expect(await call(backend, "/threads/5/history?before=-1")).toMatchObject({ status: 400 });
  });

  test("prompt, interrupt and answer answer ok; bad ids and decisions do not reach the backend", async () => {
    const { backend, calls } = stub();
    expect(await call(backend, "/threads/5/prompt", post({ text: "go" }))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await call(backend, "/threads/5/interrupt", { method: "POST" })).toEqual({
      status: 200,
      body: { ok: true },
    });
    await call(backend, "/threads/5/answer", post({ approval: "a1", decision: "allowSession" }));
    expect(calls).toEqual([
      ["prompt", "5", "go"],
      ["interrupt", "5"],
      ["answer", "5", "a1", "allowSession"],
    ]);
    expect(await call(backend, "/threads/05/interrupt", post({}))).toMatchObject({ status: 404 });
    expect(
      await call(backend, "/threads/5/answer", post({ approval: "a1", decision: "maybe" })),
    ).toMatchObject({ status: 400 });
    expect(await call(backend, "/threads/5/prompt", post({}))).toMatchObject({ status: 400 });
    expect(calls).toHaveLength(3);
  });

  test("start passes a link on; a bad link is refused before the backend", async () => {
    const { backend, calls } = stub();
    const link = { label: "ATUR-11", title: "Link threads", url: "https://app.diatur.com/x" };
    const ok = { agent: "claude", access: "edits", prompt: "Work on ATUR-11", link };
    expect(await call(backend, "/threads", post(ok))).toMatchObject({ status: 201 });
    expect(await call(backend, "/threads", post({ ...ok, link: null }))).toMatchObject({
      status: 201,
    });
    expect(calls[0]).toEqual([
      "start",
      {
        agent: "claude",
        access: "edits",
        prompt: "Work on ATUR-11",
        link,
        project: undefined,
        model: undefined,
      },
    ]);
    expect((calls[1]![1] as Record<string, unknown>).link).toBeUndefined();
    for (const bad of [
      { ...link, url: "http://app.diatur.com/x" },
      { ...link, label: "" },
      { ...link, label: "x".repeat(65) },
      { ...link, title: "é".repeat(257) },
      { ...link, title: 5 },
      "ATUR-11",
    ]) {
      expect(await call(backend, "/threads", post({ ...ok, link: bad }))).toMatchObject({
        status: 400,
      });
    }
    expect(calls).toHaveLength(2);
  });

  test("link sets or clears a thread's link", async () => {
    const { backend, calls } = stub();
    const link = { label: "ATUR-11", title: "", url: "https://app.diatur.com/x" };
    expect(await call(backend, "/threads/5/link", post({ link }))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await call(backend, "/threads/5/link", post({ link: null }))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(calls).toEqual([
      ["link", "5", link],
      ["link", "5", null],
    ]);
    expect(await call(backend, "/threads/5/link", post({}))).toMatchObject({ status: 400 });
    expect(await call(backend, "/threads/5/link", post({ link: { label: "A" } }))).toMatchObject({
      status: 400,
    });
    expect(await call(backend, "/threads/x/link", post({ link: null }))).toMatchObject({
      status: 404,
    });
    expect(calls).toHaveLength(2);
  });

  test("errors map to 400, 404 and 502 with the server's message", async () => {
    const fail = (e: Error) => stub({ interruptThread: async () => Promise.reject(e) }).backend;
    expect(await call(fail(new InputError("no")), "/threads/5/interrupt", post({}))).toEqual({
      status: 400,
      body: { error: "no" },
    });
    expect(await call(fail(new PaneGoneError("gone")), "/threads/5/interrupt", post({}))).toEqual({
      status: 404,
      body: { error: "gone" },
    });
    expect(
      await call(fail(new MuxyServerError(11, "disk full")), "/threads/5/interrupt", post({})),
    ).toEqual({ status: 502, body: { error: "disk full" } });
  });
});

describe("threadSocketData", () => {
  test("needs a session id; after is optional", () => {
    expect(threadSocketData(new URL("http://b/thread?session=12&after=40"))).toMatchObject({
      session: "12",
      after: 40,
    });
    expect(threadSocketData(new URL("http://b/thread?session=12"))).toMatchObject({ after: null });
    expect(typeof threadSocketData(new URL("http://b/thread"))).toBe("string");
    expect(typeof threadSocketData(new URL("http://b/thread?session=1&after=x"))).toBe("string");
  });
});

describe("ThreadHub", () => {
  test("a ping before the thread opened is answered after opened, which stays first", async () => {
    const gate = Promise.withResolvers<void>();
    const { backend } = stub({
      openThread: async (_id, _after, handlers) => {
        await gate.promise;
        handlers.onOpened({
          info: {
            agent: "codex",
            title: "t",
            state: "idle",
            model: null,
            agentSession: null,
            pending: [],
            terminal: null,
            link: null,
          },
          records: [],
          moreBefore: false,
          restart: null,
        });
        handlers.onRecords([{ seq: 2, time: 1, event: { kind: "turnStarted" } }], () => undefined);
        return { close: () => undefined };
      },
    });
    const data = threadSocketData(new URL("http://bridge/thread?session=5"));
    if (typeof data === "string") throw new Error(data);
    const sent: { type: string }[] = [];
    const ws = { data, send: (t: string) => sent.push(JSON.parse(t)), close: () => undefined };
    const hub = new ThreadHub(backend);
    const opening = hub.open(ws);
    hub.message(ws, '{"type":"ping"}');
    expect(sent).toEqual([]);
    gate.resolve();
    await opening;
    expect(sent.map((m) => m.type)).toEqual(["opened", "pong", "records"]);
  });

  test("records are acknowledged only while the send buffer is small, else on drain", async () => {
    let records: ((acked: () => void) => void) | null = null;
    const { backend } = stub({
      openThread: async (_id, _after, handlers) => {
        records = (ack) => handlers.onRecords([], ack);
        return { close: () => undefined };
      },
    });
    const data = threadSocketData(new URL("http://bridge/thread?session=5"));
    if (typeof data === "string") throw new Error(data);
    let buffered = 0;
    const ws = {
      data,
      send: () => undefined,
      close: () => undefined,
      getBufferedAmount: () => buffered,
    };
    const hub = new ThreadHub(backend);
    await hub.open(ws);
    let acks = 0;
    records!(() => acks++);
    expect(acks).toBe(1);
    buffered = MAX_UNACKED_BUFFER + 1;
    records!(() => acks++);
    expect(acks).toBe(1);
    hub.drain(ws);
    expect(acks).toBe(1);
    buffered = 0;
    hub.drain(ws);
    hub.drain(ws);
    expect(acks).toBe(2);
  });
});
