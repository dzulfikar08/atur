/**
 * Agent thread routes (ATUR-9): `<machineId>~<session>` ids, machine ownership
 * as authz, everything relayed to the machine's bridge through the caller's
 * BridgeRelay DO (a fake here; the 101 upgrade needs workerd).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../lib/env";
import * as schema from "../../db/schema";
import { errorMiddleware } from "../../middleware/error";
import * as machines from "../../services/bridgeMachines";
import { threadPushMessage, threadEventSchema } from "../../services/agentPush";
import type { RelayRequest } from "../../lib/relayProtocol";
import { createTestDb, sqliteSupported, type TestDb } from "../../test/sqliteD1";
import { fakeRelay, type FakeRelay } from "../../test/fakeRelay";
import { agentThreadRoutes } from "../agentThreads";
import { ISSUE_TEXT_NOTICE } from "../../services/threadTurn";

const WS = { Upgrade: "websocket" };
const json = (status: number, body: unknown) => ({
  status,
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode(JSON.stringify(body)),
});
const bodyOf = (req: RelayRequest) => JSON.parse(new TextDecoder().decode(req.body)) as unknown;

describe.skipIf(!sqliteSupported)("agent thread routes", () => {
  let t: TestDb;
  let app: Hono<{ Bindings: Env }>;
  let relay: FakeRelay;
  let env: Partial<Env>;
  let mine: machines.BridgeMachine;
  let theirs: machines.BridgeMachine;

  const call = (path: string, init: RequestInit = {}) => app.request(path, init, env as never);
  const post = (path: string, body?: unknown) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const audit = () => t.db.select().from(schema.paneAudit);
  const online = {
    hostname: "h",
    backend: "atur-terminal",
    version: "0.5.0",
    features: [],
    connected_at: 1,
  };

  beforeEach(async () => {
    t = await createTestDb();
    relay = fakeRelay();
    env = { DB: t.d1, BRIDGE_RELAY: relay.namespace };
    await t.db.insert(schema.users).values([
      { id: "me", email: "me@example.com", username: "me" },
      { id: "them", email: "them@example.com", username: "them" },
    ]);
    ({ machine: mine } = await machines.createMachine(t.db, "me", "Laptop"));
    ({ machine: theirs } = await machines.createMachine(t.db, "them", "Their box"));
    app = new Hono<{ Bindings: Env }>();
    app.use("*", errorMiddleware);
    app.use("*", async (c, next) => {
      c.set("user", { sub: "me", email: "me@example.com" } as never);
      await next();
    });
    app.route("/api/threads", agentThreadRoutes);
  });

  describe("GET /", () => {
    it("aggregates the caller's online machines with prefixed thread ids", async () => {
      const { machine: second } = await machines.createMachine(t.db, "me", "Desktop");
      const { machine: offline } = await machines.createMachine(t.db, "me", "Off");
      relay.online = { [mine.id]: online, [second.id]: online, [theirs.id]: online };
      const project = { id: "a".repeat(32), name: "Home", directory: "/home/me" };
      const agents = [{ agent: "codex", available: true, reason: null }];
      relay.respond = (machineId) =>
        machineId === mine.id
          ? json(200, {
              supported: true,
              threads: [{ id: "12", title: "Fix", agent: "codex", state: "blocked" }],
              projects: [project],
              agents,
            })
          : json(404, { error: "not found" });
      const res = await call("/api/threads");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { threads: unknown[]; machines: { name: string }[] };
      expect(body.threads).toEqual([
        { id: `${mine.id}~12`, title: "Fix", agent: "codex", state: "blocked" },
      ]);
      expect(body.machines.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { machine: second.id, name: "Desktop", supported: false, projects: [], agents: [] },
        { machine: mine.id, name: "Laptop", supported: true, projects: [project], agents },
      ]);
      expect(relay.requests.map((r) => r.req.path)).toEqual(["/threads", "/threads"]);
      expect(relay.requests.some((r) => r.machineId === offline.id)).toBe(false);
    });

    it("bridge 0.6.0's parent is prefixed like the id; the rest passes through", async () => {
      relay.online = { [mine.id]: online };
      const extra = { background: 2, pullRequest: { number: 12, state: "open", checks: null } };
      relay.respond = () =>
        json(200, {
          supported: true,
          threads: [
            { id: "12", parent: "9", ...extra },
            { id: "9", parent: null, background: 0, pullRequest: null },
            { id: "8" },
          ],
          projects: [],
          agents: [{ agent: "claude", available: true, reason: null, models: [{ id: "m" }] }],
        });
      const body = (await (await call("/api/threads")).json()) as {
        threads: unknown[];
        machines: { agents: unknown[] }[];
      };
      expect(body.threads).toEqual([
        { id: `${mine.id}~12`, parent: `${mine.id}~9`, ...extra },
        { id: `${mine.id}~9`, parent: null, background: 0, pullRequest: null },
        { id: `${mine.id}~8` },
      ]);
      expect(body.machines[0]?.agents).toEqual([
        { agent: "claude", available: true, reason: null, models: [{ id: "m" }] },
      ]);
    });

    it("is empty without machines, and survives a relay that throws", async () => {
      await machines.revoke(t.db, "me", mine.id);
      expect(await (await call("/api/threads")).json()).toEqual({ threads: [], machines: [] });
      ({ machine: mine } = await machines.createMachine(t.db, "me", "Laptop 2"));
      relay.stubOverride = {
        onlineMachines: async () => {
          throw new Error("relay down");
        },
      };
      const res = await call("/api/threads");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ threads: [], machines: [] });
    });
  });

  describe("POST /", () => {
    it("starts on the named machine, without the machine in the body, and prefixes the id", async () => {
      relay.respond = () => json(201, { thread: { id: "77", title: "Fix it" } });
      const res = await post("/api/threads", {
        machine: mine.id,
        agent: "codex",
        access: "ask",
        prompt: "Fix it",
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ thread: { id: `${mine.id}~77`, title: "Fix it" } });
      const [sent] = relay.requests;
      expect(sent).toMatchObject({ machineId: mine.id, req: { method: "POST", path: "/threads" } });
      expect(bodyOf(sent!.req)).toEqual({ agent: "codex", access: "ask", prompt: "Fix it" });
      expect(await audit()).toMatchObject([
        { userId: "me", paneId: `thread-start:${mine.id}~77 agent=codex access=ask` },
      ]);
    });

    it("refuses another user's machine and a missing machine; passes bridge errors through", async () => {
      expect((await post("/api/threads", { machine: theirs.id, prompt: "x" })).status).toBe(403);
      expect((await post("/api/threads", { prompt: "x" })).status).toBe(400);
      expect(relay.requests).toHaveLength(0);
      relay.respond = () => json(400, { error: "agent must be one of claude, codex" });
      const bad = await post("/api/threads", { machine: mine.id, agent: "x" });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: "agent must be one of claude, codex" });
      relay.respond = () => json(404, { error: "not found" });
      expect((await post("/api/threads", { machine: mine.id })).status).toBe(501);
      expect(await audit()).toHaveLength(0);
    });
  });

  describe("issue threads (ATUR-11)", () => {
    const ISSUE = "11111111-1111-4111-8111-111111111111";
    const SECRET = "33333333-3333-4333-8333-333333333333";
    const URL_7 = "https://app.diatur.com/acme/projects/pr-a/issues/7";
    const links = () => t.db.select().from(schema.agentSessions);
    const NOW = "2026-12-01T00:00:00.000Z";

    beforeEach(async () => {
      await t.db.insert(schema.workspaces).values([
        { id: "ws-a", name: "Acme", slug: "acme", ownerId: "me" },
        { id: "ws-b", name: "Other", slug: "other", ownerId: "them" },
      ]);
      await t.db.insert(schema.projects).values([
        { id: "pr-a", name: "App", identifier: "APP", workspaceId: "ws-a" },
        { id: "pr-b", name: "Secret", identifier: "SEC", workspaceId: "ws-b" },
      ]);
      const now = NOW;
      await t.db.insert(schema.issues).values([
        {
          id: ISSUE,
          name: "Fix login",
          sequenceId: 7,
          projectId: "pr-a",
          workspaceId: "ws-a",
          descriptionHtml: "<p>Users <strong>can&#39;t</strong> log in.</p>",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: SECRET,
          name: "Not yours",
          sequenceId: 1,
          projectId: "pr-b",
          workspaceId: "ws-b",
          createdAt: now,
          updatedAt: now,
        },
      ]);
    });

    it("starts from an issue: prompt and link from the issue, and the thread is linked", async () => {
      relay.respond = () =>
        json(201, {
          thread: { id: "77", title: "Work on Atur issue APP-7", directory: "/srv/app" },
        });
      const res = await post("/api/threads", {
        machine: mine.id,
        issue: ISSUE,
        issue_updated_at: NOW,
        agent: "claude",
        access: "edits",
        prompt: "Start with the tests",
        link: { label: "X", title: "spoofed", url: "https://evil.example" },
      });
      expect(res.status).toBe(201);
      expect(bodyOf(relay.requests[0]!.req)).toEqual({
        agent: "claude",
        access: "edits",
        prompt: `Work on Atur issue APP-7: ${URL_7}\n\n${ISSUE_TEXT_NOTICE}\n\n> Fix login\n>\n> Users can't log in.\n\nNote from the person who started this thread: Start with the tests\n\nWhen done, summarize what you changed.`,
        link: { label: "APP-7", title: "Fix login", url: URL_7 },
      });
      expect(await links()).toMatchObject([
        {
          machineId: mine.id,
          paneId: "77",
          issueId: ISSUE,
          workspaceId: "ws-a",
          agent: "claude",
          source: "manual",
          kind: "thread",
          state: "working",
          cwd: "/srv/app",
          linkedById: "me",
        },
      ]);
      expect((await audit())[0]!.paneId).toBe(
        `thread-start:${mine.id}~77 agent=claude access=edits issue=APP-7`,
      );
    });

    it("refuses an issue outside the caller's workspaces and links nothing when the start fails", async () => {
      const start = { machine: mine.id, agent: "claude", access: "ask", issue_updated_at: NOW };
      expect((await post("/api/threads", { ...start, issue: SECRET })).status).toBe(403);
      expect((await post("/api/threads", { ...start, issue: "APP-7" })).status).toBe(404);
      // The issue the user saw must be the issue now.
      const stale = await post("/api/threads", {
        ...start,
        issue: ISSUE,
        issue_updated_at: "2026-11-30T00:00:00.000Z",
      });
      expect(stale.status).toBe(409);
      const { issue_updated_at: _, ...unstamped } = start;
      expect((await post("/api/threads", { ...unstamped, issue: ISSUE })).status).toBe(400);
      expect(relay.requests).toHaveLength(0);
      relay.respond = () => json(502, { error: "atur-term down" });
      expect(
        (await post("/api/threads", { ...start, issue: "APP-7", workspace: "acme" })).status,
      ).toBe(502);
      expect(await links()).toHaveLength(0);
    });

    it("a start doesn't take over a row of that id in a workspace the caller can't see", async () => {
      await t.db.insert(schema.agentSessions).values({
        id: "stale",
        paneId: "77",
        machineId: mine.id,
        workspaceId: "ws-b",
        projectId: "pr-b",
        issueId: SECRET,
        source: "manual",
        kind: "thread",
        state: "idle",
        stateAt: 1,
        linkedById: "them",
        createdAt: 1,
        updatedAt: 1,
      });
      relay.respond = () => json(201, { thread: { id: "77", title: "t", directory: "/w" } });
      const res = await post("/api/threads", {
        machine: mine.id,
        issue: ISSUE,
        issue_updated_at: NOW,
        agent: "claude",
        access: "ask",
      });
      expect(res.status).toBe(201);
      expect(await links()).toMatchObject([{ id: "stale", issueId: SECRET }]);
    });

    it("links and unlinks an existing thread on the machine and in agent_sessions", async () => {
      relay.respond = () => json(200, { ok: true });
      const tid = encodeURIComponent(`${mine.id}~12`);
      const linked = await post(`/api/threads/${tid}/link`, { issue: ISSUE });
      expect(linked.status).toBe(200);
      const body = (await linked.json()) as { link: unknown; session: { paneId: string } };
      expect(body.link).toEqual({ label: "APP-7", title: "Fix login", url: URL_7 });
      expect(body.session.paneId).toBe(`${mine.id}~12`);
      expect(relay.requests[0]).toMatchObject({ req: { path: "/threads/12/link" } });
      expect(bodyOf(relay.requests[0]!.req)).toEqual({ link: body.link });
      expect(await links()).toMatchObject([{ paneId: "12", issueId: ISSUE, kind: "thread" }]);

      const unlinked = await post(`/api/threads/${tid}/link`, { issue: null });
      expect(await unlinked.json()).toEqual({ ok: true, link: null, session: null });
      expect(bodyOf(relay.requests[1]!.req)).toEqual({ link: null });
      expect(await links()).toHaveLength(0);

      expect((await post(`/api/threads/${tid}/link`, {})).status).toBe(400);
      const keyed = await call(`/api/threads/${tid}/link`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-API-Key": "pk_live_test" },
        body: JSON.stringify({ issue: ISSUE }),
      });
      expect(keyed.status).toBe(403);
      expect((await post(`/api/threads/${tid}/link`, { issue: SECRET })).status).toBe(403);
      const theirsId = encodeURIComponent(`${theirs.id}~12`);
      expect((await post(`/api/threads/${theirsId}/link`, { issue: ISSUE })).status).toBe(403);
      // The machine refusing leaves the database alone.
      relay.respond = () => json(404, { error: "unknown session 12" });
      expect((await post(`/api/threads/${tid}/link`, { issue: ISSUE })).status).toBe(404);
      expect(await links()).toHaveLength(0);
    });
  });

  describe("per thread", () => {
    const id = () => encodeURIComponent(`${mine.id}~12`);

    it("history forwards before/max to the machine-local thread", async () => {
      relay.respond = () => json(200, { records: [], moreBefore: false });
      const res = await call(`/api/threads/${id()}/history?before=40&max=200`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ records: [], moreBefore: false });
      expect(relay.requests[0]?.req).toMatchObject({
        method: "GET",
        path: "/threads/12/history?before=40&max=200",
      });
      await call(`/api/threads/${id()}/history`);
      expect(relay.requests[1]?.req.path).toBe("/threads/12/history");
      expect((await call(`/api/threads/${id()}/history?max=-1`)).status).toBe(400);
    });

    it("an image is passed through as WebP after its hash is checked", async () => {
      const hash = "a".repeat(64);
      relay.respond = () => ({
        status: 200,
        headers: { "content-type": "image/webp" },
        body: new TextEncoder().encode("RIFFwebp"),
      });
      const res = await call(`/api/threads/${id()}/images/${hash}?thumbnail=1`, {
        headers: { "X-API-Key": "pk_live_test" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/webp");
      expect(res.headers.get("cache-control")).toContain("private");
      expect(await res.text()).toBe("RIFFwebp");
      expect(relay.requests[0]?.req).toMatchObject({
        method: "GET",
        path: `/threads/12/images/${hash}?thumbnail=1`,
      });
      await call(`/api/threads/${id()}/images/${hash}`);
      expect(relay.requests[1]?.req.path).toBe(`/threads/12/images/${hash}`);
      expect((await call(`/api/threads/${id()}/images/${"A".repeat(64)}`)).status).toBe(400);
      expect((await call(`/api/threads/${id()}/images/..%2Fx`)).status).toBe(400);
      const theirsId = encodeURIComponent(`${theirs.id}~12`);
      expect((await call(`/api/threads/${theirsId}/images/${hash}`)).status).toBe(403);
      // A bridge error stays JSON.
      relay.respond = () => json(502, { error: "no such image" });
      const missing = await call(`/api/threads/${id()}/images/${hash}`);
      expect(missing.status).toBe(502);
      expect(await missing.json()).toEqual({ error: "no such image" });
      expect(relay.requests).toHaveLength(3);
    });

    it("prompt, interrupt and answer pass the body through and are audited", async () => {
      relay.respond = () => json(200, { ok: true });
      expect(await (await post(`/api/threads/${id()}/prompt`, { text: "go" })).json()).toEqual({
        ok: true,
      });
      await post(`/api/threads/${id()}/interrupt`);
      await post(`/api/threads/${id()}/answer`, { approval: "a1", decision: "deny" });
      expect(relay.requests.map((r) => [r.req.path, bodyOf(r.req)])).toEqual([
        ["/threads/12/prompt", { text: "go" }],
        ["/threads/12/interrupt", {}],
        ["/threads/12/answer", { approval: "a1", decision: "deny" }],
      ]);
      expect((await audit()).map((r) => r.paneId).sort()).toEqual(
        [
          `thread-answer:${mine.id}~12 approval=a1 decision=deny`,
          `thread-interrupt:${mine.id}~12`,
          `thread-prompt:${mine.id}~12`,
        ].sort(),
      );
    });

    it("question, queue, resume, rewind and settings pass the body through and are audited", async () => {
      relay.respond = () => json(200, { ok: true });
      const sent = [
        ["question", { question: "q1", answers: [{ selected: ["SQLite"], text: "and tests" }] }],
        ["question", { question: "q2", answers: null }],
        ["queue", { id: "18446744073709551615", action: "sendNow" }],
        ["resume", {}],
        ["rewind", { prompt: 12, restore_files: true, text: "Use a cookie instead" }],
        ["settings", { model: null, plan: false, access: "edits" }],
        ["prompt", { text: "now", steer: true }],
      ] as const;
      for (const [action, body] of sent) {
        const res = await post(`/api/threads/${id()}/${action}`, body);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
      }
      expect(relay.requests.map((r) => [r.req.path, bodyOf(r.req)])).toEqual(
        sent.map(([action, body]) => [`/threads/12/${action}`, body]),
      );
      const thread = `${mine.id}~12`;
      expect((await audit()).map((r) => r.paneId).sort()).toEqual(
        [
          `thread-question:${thread} question=q1 answer=answered`,
          `thread-question:${thread} question=q2 answer=declined`,
          `thread-queue:${thread} id=18446744073709551615 action=sendNow`,
          `thread-resume:${thread}`,
          `thread-rewind:${thread} prompt=12 files=true text=yes`,
          `thread-settings:${thread} model=default access=edits plan=false`,
          `thread-prompt:${thread}`,
        ].sort(),
      );
    });

    it("a bridge before 0.6.0 gets 501 'Update atur-bridge'; a thread's own 404 and 409 pass", async () => {
      relay.respond = () => json(404, { error: "not found" });
      for (const action of ["question", "queue", "resume", "rewind", "settings"]) {
        const res = await post(`/api/threads/${id()}/${action}`, {});
        expect(res.status).toBe(501);
        expect(await res.json()).toEqual({ error: "Update atur-bridge on your computer" });
      }
      // The older routes keep their message.
      const prompt = await post(`/api/threads/${id()}/prompt`, { text: "x" });
      expect(await prompt.json()).toEqual({
        error: "this bridge is too old for agent threads; update atur-bridge",
      });
      relay.respond = () => json(404, { error: "unknown session 12" });
      expect((await post(`/api/threads/${id()}/resume`)).status).toBe(404);
      relay.respond = () =>
        json(501, { error: "Atur Terminal 2.2.0 can't do this yet: update Atur Terminal" });
      const old = await post(`/api/threads/${id()}/resume`);
      expect(old.status).toBe(501);
      expect(await old.json()).toEqual({
        error: "Atur Terminal 2.2.0 can't do this yet: update Atur Terminal",
      });
      relay.respond = () => json(400, { error: "refused while the agent works" });
      expect((await post(`/api/threads/${id()}/rewind`, { prompt: 3 })).status).toBe(400);
      expect(await audit()).toEqual([]);
    });

    it("an API key can read and stop threads but not start, prompt or answer them", async () => {
      const id = encodeURIComponent(`${mine.id}~12`);
      relay.respond = () => json(200, { ok: true, records: [], moreBefore: false });
      // A key as X-API-Key or as a Bearer token.
      const keys: Record<string, string>[] = [
        { "content-type": "application/json", "X-API-Key": "pk_live_test" },
        { "content-type": "application/json", Authorization: "Bearer pk_live_test" },
      ];
      for (const key of keys) {
        for (const [path, body] of [
          ["/api/threads", { machine: mine.id, agent: "codex", access: "full", prompt: "hi" }],
          [`/api/threads/${id}/prompt`, { text: "hi" }],
          [`/api/threads/${id}/answer`, { approval: "a1", decision: "allow" }],
          [`/api/threads/${id}/question`, { question: "q1", answers: null }],
          [`/api/threads/${id}/queue`, { id: "3", action: "remove" }],
          [`/api/threads/${id}/resume`, {}],
          [`/api/threads/${id}/rewind`, { prompt: 3 }],
          [`/api/threads/${id}/settings`, { plan: false }],
        ] as const) {
          const res = await call(path, {
            method: "POST",
            headers: key,
            body: JSON.stringify(body),
          });
          expect(res.status).toBe(403);
        }
      }
      expect(relay.requests).toHaveLength(0);
      expect(await audit()).toEqual([]);
      // Stopping and reading still work.
      const key = { "content-type": "application/json", "X-API-Key": "pk_live_test" };
      const stop = await call(`/api/threads/${id}/interrupt`, { method: "POST", headers: key });
      expect(stop.status).toBe(200);
      const history = await call(`/api/threads/${id}/history`, { headers: key });
      expect(history.status).toBe(200);
      expect(relay.requests.map((r) => r.req.path)).toEqual([
        "/threads/12/interrupt",
        "/threads/12/history",
      ]);
    });

    it("refuses another user's thread, a legacy id and a non-numeric session", async () => {
      const theirsId = encodeURIComponent(`${theirs.id}~12`);
      expect((await post(`/api/threads/${theirsId}/interrupt`)).status).toBe(403);
      expect((await post(`/api/threads/12/interrupt`)).status).toBe(404);
      expect(
        (await post(`/api/threads/${encodeURIComponent(`${mine.id}~w1:p1`)}/interrupt`)).status,
      ).toBe(404);
      expect(relay.requests).toHaveLength(0);
    });

    it("502s when the relay throws", async () => {
      relay.stubOverride = {
        request: async () => {
          throw new Error("relay down");
        },
      };
      expect((await post(`/api/threads/${id()}/interrupt`)).status).toBe(502);
    });
  });

  describe("GET /stream", () => {
    it("opens the bridge's /thread stream on the owner's machine", async () => {
      const res = await call(`/api/threads/stream?thread=${mine.id}~12&after=40`, { headers: WS });
      // The fake relay answers "machine offline" instead of a 101.
      expect(res.status).toBe(502);
      const url = new URL(relay.fetched[0]!.url);
      expect(url.pathname).toBe("/client");
      expect(url.searchParams.get("machine")).toBe(mine.id);
      expect(url.searchParams.get("path")).toBe("/thread?session=12&after=40");
      expect(url.searchParams.has("audit")).toBe(false);
      await call(`/api/threads/stream?thread=${mine.id}~12`, { headers: WS });
      expect(new URL(relay.fetched[1]!.url).searchParams.get("path")).toBe("/thread?session=12");
      // after=0 is a fresh open, not a resume.
      await call(`/api/threads/stream?thread=${mine.id}~12&after=0`, { headers: WS });
      expect(new URL(relay.fetched[2]!.url).searchParams.get("path")).toBe("/thread?session=12");
    });

    it("426s without an upgrade; 403s another user's machine; 400s a bad after", async () => {
      expect((await call(`/api/threads/stream?thread=${mine.id}~12`)).status).toBe(426);
      expect(
        (await call(`/api/threads/stream?thread=${theirs.id}~12`, { headers: WS })).status,
      ).toBe(403);
      expect(
        (await call(`/api/threads/stream?thread=${mine.id}~12&after=x`, { headers: WS })).status,
      ).toBe(400);
      expect((await call(`/api/threads/stream`, { headers: WS })).status).toBe(400);
      expect(relay.fetched).toHaveLength(0);
    });
  });
});

describe("thread push", () => {
  const event = threadEventSchema.parse({
    type: "thread",
    thread_id: "m1~12",
    status: "blocked",
    agent: "codex",
    title: "Fix the build",
    approval_id: "ap-1",
    approval_title: "cargo test",
  });

  it("a blocked thread asks for approval with the thread-approval actions", () => {
    expect(threadPushMessage(event, "Laptop")).toEqual({
      title: "Fix the build",
      body: "Approve? cargo test · Laptop",
      sound: "default",
      priority: "high",
      channelId: "agents",
      categoryId: "thread-approval",
      data: { type: "thread", thread_id: "m1~12", status: "blocked", approval_id: "ap-1" },
    });
  });

  it("a finished turn has no category and no approval id", () => {
    const done = threadPushMessage(
      { ...event, status: "done", title: null, approval_id: null, approval_title: null },
      "Laptop",
    );
    expect(done).toEqual({
      title: "Codex",
      body: "Finished · Laptop",
      sound: "default",
      priority: "high",
      channelId: "agents",
      data: { type: "thread", thread_id: "m1~12", status: "done" },
    });
  });

  it("a thread blocked on a question shows its text, without approval actions", () => {
    const question = threadEventSchema.parse({
      type: "thread",
      thread_id: "m1~12",
      status: "blocked",
      agent: "claude",
      title: "Pick a database",
      approval_id: null,
      approval_title: null,
      question_id: "q1",
      question_text: `Which database should the service use? ${"x".repeat(400)}`,
    });
    expect(question.question_text).toHaveLength(300);
    const message = threadPushMessage(question, "Laptop");
    expect(message).toEqual({
      title: "Pick a database",
      body: `${question.question_text} · Laptop`,
      sound: "default",
      priority: "high",
      channelId: "agents",
      data: { type: "thread", thread_id: "m1~12", status: "blocked", question_id: "q1" },
    });
    // No text: a plain line. An approval waiting too wins.
    expect(threadPushMessage({ ...question, question_text: null }, "Laptop").body).toBe(
      "Has a question for you · Laptop",
    );
    const both = threadPushMessage({ ...event, question_id: "q1", question_text: "Which?" }, "L");
    expect(both).toMatchObject({ body: "Approve? cargo test · L", categoryId: "thread-approval" });
    expect(both.data).not.toHaveProperty("question_id");
    // A bridge before 0.6.0 sends neither field.
    expect(
      threadEventSchema.parse({ type: "thread", thread_id: "1", status: "blocked" }),
    ).not.toHaveProperty("question_id");
  });

  it("the schema takes the bridge's event and refuses a pane event", () => {
    expect(threadEventSchema.safeParse({ pane_id: "p1", status: "done" }).success).toBe(false);
    expect(
      threadEventSchema.safeParse({ type: "thread", thread_id: "12", status: "working" }).success,
    ).toBe(false);
    expect(
      threadEventSchema.parse({
        type: "thread",
        thread_id: "12",
        status: "done",
        title: "x".repeat(300),
      }).title,
    ).toHaveLength(200);
  });
});
