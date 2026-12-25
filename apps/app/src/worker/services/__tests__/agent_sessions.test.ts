import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as schema from "../../db/schema";
import type { DbClient } from "../../db/index";
import type { Env } from "../../lib/env";
import { createTestDb, sqliteSupported } from "../../test/sqliteD1";
import { handleTool, TOOLS } from "../../routes/mcp/index";
import * as sessions from "../agentSessions";
import * as commentsService from "../comments";

describe("parseClaim / sessionIdFromPath / paneKey", () => {
  it("reads the agent and pane id from a claim comment", () => {
    expect(
      sessions.parseClaim(
        "<p>Picked up by omp/firstmate (pane abc-123).<br>Observe: https://app.diatur.com/panes/abc-123</p>",
      ),
    ).toEqual({ agent: "omp/firstmate", paneId: "abc-123" });
    expect(sessions.parseClaim("Picked up by codex (pane m1~p_7)")?.paneId).toBe("m1~p_7");
  });

  it("ignores prose and unfilled templates", () => {
    expect(sessions.parseClaim("I picked this up yesterday")).toBeNull();
    expect(sessions.parseClaim("Picked up by <agent-name> (pane <pane-id>)")).toBeNull();
  });

  it("derives the session id from a transcript path and splits pane ids", () => {
    expect(sessions.sessionIdFromPath("/x/2026-09-01T14-13_01a05d51-3006.jsonl")).toBe(
      "01a05d51-3006",
    );
    expect(sessions.sessionIdFromPath(null)).toBeNull();
    expect(sessions.paneKey("m1~p2")).toEqual({ machineId: "m1", paneId: "p2" });
    expect(sessions.paneKey("p2", "m9")).toEqual({ machineId: "m9", paneId: "p2" });
    expect(sessions.paneKey("p2")).toEqual({ machineId: "", paneId: "p2" });
  });
});

describe.skipIf(!sqliteSupported)("agent sessions", () => {
  let db: DbClient;
  const env = {} as Env;
  const NOW = "2026-10-30T00:00:00.000Z";

  async function expectStatus(fn: () => Promise<unknown>, status: number) {
    try {
      await fn();
    } catch (err) {
      expect(err).toBeInstanceOf(HTTPException);
      expect((err as HTTPException).status).toBe(status);
      return;
    }
    throw new Error(`expected HTTPException(${status})`);
  }

  const state = (id: string, name: string, groupName: string, key: string) =>
    db.insert(schema.states).values({
      id,
      name,
      groupName,
      key,
      projectId: "pr-a",
      workspaceId: "ws-a",
      sequence: 0,
    });

  const comments = async (issueId: string) =>
    (await db.select().from(schema.issueComments)).filter((c) => c.issueId === issueId);

  beforeEach(async () => {
    db = (await createTestDb()).db;
    await db.insert(schema.users).values([
      { id: "u1", email: "u1@example.com", username: "u1" },
      { id: "u2", email: "u2@example.com", username: "u2" },
    ]);
    await db.insert(schema.workspaces).values([
      { id: "ws-a", name: "Acme", slug: "acme", ownerId: "u1" },
      { id: "ws-b", name: "Other", slug: "other", ownerId: "u2" },
    ]);
    await db.insert(schema.projects).values([
      { id: "pr-a", name: "App", identifier: "APP", workspaceId: "ws-a" },
      { id: "pr-b", name: "Secret", identifier: "SEC", workspaceId: "ws-b" },
    ]);
    // m1 and m2 are u1's machines, m9 is u2's.
    await db.insert(schema.bridgeMachines).values(
      [
        ["m1", "u1"],
        ["m2", "u1"],
        ["m9", "u2"],
      ].map(([id, userId]) => ({
        id: id!,
        userId: userId!,
        name: id!,
        tokenHash: `h-${id}`,
        createdAt: NOW,
      })),
    );
    await state("st-prog", "In Progress", "started", "in_progress");
    await state("st-review", "Need Review", "started", "need_review");
    await state("st-needs", "Needs You", "started", "needs_you");
    await state("st-done", "Done", "completed", "done");
    await db.insert(schema.issues).values([
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Fix login",
        sequenceId: 7,
        projectId: "pr-a",
        workspaceId: "ws-a",
        stateId: "st-prog",
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Second",
        sequenceId: 8,
        projectId: "pr-a",
        workspaceId: "ws-a",
        stateId: "st-prog",
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        name: "Not yours",
        sequenceId: 1,
        projectId: "pr-b",
        workspaceId: "ws-b",
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);
  });

  const I1 = "11111111-1111-4111-8111-111111111111";
  const I2 = "22222222-2222-4222-8222-222222222222";

  it("links a pane by issue key, resolves the wire shape, and filters by client pane id", async () => {
    const wire = await sessions.linkForUser(db, "u1", {
      pane_id: "m1~p9",
      workspace: "acme",
      issue_id: "app-7",
      agent: "omp/x",
    });
    expect(wire).toMatchObject({
      paneId: "m1~p9",
      machineId: "m1",
      localPaneId: "p9",
      source: "manual",
      state: "unknown",
      agent: "omp/x",
      issue: {
        id: I1,
        key: "APP-7",
        name: "Fix login",
        workspaceSlug: "acme",
        stateKey: "in_progress",
        url: `https://app.diatur.com/acme/projects/pr-a/issues/7`,
      },
    });
    const hit = await sessions.list(db, { workspaceIds: ["ws-a"], panes: ["m1~p9"] });
    expect(hit).toHaveLength(1);
    expect(await sessions.list(db, { workspaceIds: ["ws-a"], panes: ["m1~other"] })).toEqual([]);
  });

  it("re-linking replaces the pane's link; unlink removes it", async () => {
    const base = { pane_id: "p1", workspace: "acme" };
    await sessions.linkForUser(db, "u1", { ...base, issue_id: I1 });
    await sessions.linkForUser(db, "u1", { ...base, issue_id: "APP-8" });
    const rows = await sessions.list(db, { workspaceIds: ["ws-a"] });
    expect(rows.map((r) => r.issue.key)).toEqual(["APP-8"]);
    await sessions.unlinkPane(db, "", "p1");
    expect(await sessions.list(db, { workspaceIds: ["ws-a"] })).toEqual([]);
  });

  it("refuses issues in workspaces the caller is not a member of, and unknown issues", async () => {
    await expectStatus(
      () =>
        sessions.linkForUser(db, "u1", { pane_id: "p1", workspace: "other", issue_id: "SEC-1" }),
      403,
    );
    await expectStatus(
      () =>
        sessions.linkForUser(db, "u1", { pane_id: "p1", workspace: "acme", issue_id: "APP-99" }),
      404,
    );
    await expectStatus(
      () => sessions.linkForUser(db, "u1", { pane_id: "p1", workspace: "acme", issue_id: "SEC-1" }),
      404,
    );
  });

  it("reads are scoped to the caller's workspaces", async () => {
    await sessions.linkForUser(db, "u1", { pane_id: "p1", workspace: "acme", issue_id: I1 });
    await sessions.linkForUser(db, "u2", { pane_id: "p2", workspace: "other", issue_id: "SEC-1" });
    expect((await sessions.list(db, { workspaceIds: ["ws-a"] })).map((r) => r.paneId)).toEqual([
      "p1",
    ]);
    expect(await sessions.list(db, { workspaceIds: [] })).toEqual([]);
  });

  it("a claim comment links the pane; a later hook report fills the session without moving the issue", async () => {
    await commentsService.create(
      db,
      env,
      "u1",
      I1,
      { comment_html: "<p>Picked up by omp/firstmate (pane m1~p3).</p>" },
      { sub: "u1" },
    );
    let [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
    expect(row).toMatchObject({ paneId: "m1~p3", source: "claim_comment", state: "working" });

    // The hook saw MCP calls on another issue in the same session: the explicit claim stays.
    await sessions.linkPane(db, {
      machineId: "",
      paneId: "p3",
      workspaceId: "ws-a",
      projectId: "pr-a",
      issueId: I2,
      sessionId: "sess-1",
      source: "usage_hook",
      linkedById: "u1", // the hook reports as the signed-in user (PUT /link)
    });
    [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
    expect(row).toMatchObject({ source: "claim_comment", sessionId: "sess-1", machineId: "m1" });
    expect(row!.issue.id).toBe(I1);

    // A new explicit claim wins.
    await commentsService.create(
      db,
      env,
      "u1",
      I2,
      { comment_html: "Picked up by omp/firstmate (pane m1~p3)" },
      { sub: "u1" },
    );
    [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
    expect(row!.issue.id).toBe(I2);
  });

  it("a hook link alone creates a working, hook-sourced link and a bare id adopts its machine", async () => {
    await sessions.linkPane(db, {
      machineId: "",
      paneId: "p4",
      workspaceId: "ws-a",
      projectId: "pr-a",
      issueId: I1,
      sessionId: "s",
      source: "usage_hook",
      state: "working",
      linkedById: "u1",
    });
    // Only the machine's owner, who linked the row, binds it to the machine.
    await sessions.adoptMachine(db, "m9", "p4", "u2");
    expect(await sessions.list(db, { workspaceIds: ["ws-a"], panes: ["m9~p4"] })).toMatchObject([
      { machineId: null },
    ]);
    await sessions.adoptMachine(db, "m2", "p4", "u1");
    const [row] = await sessions.list(db, { workspaceIds: ["ws-a"], panes: ["m2~p4"] });
    expect(row).toMatchObject({ paneId: "m2~p4", source: "usage_hook", state: "working" });
  });

  it("ended sessions drop out of the active list and ignore agent events", async () => {
    await sessions.linkForUser(db, "u1", { pane_id: "p5", workspace: "acme", issue_id: I1 });
    await sessions.endSession(db, "", "p5", null);
    expect(await sessions.list(db, { workspaceIds: ["ws-a"], activeOnly: true })).toEqual([]);
    expect(await sessions.list(db, { workspaceIds: ["ws-a"] })).toHaveLength(1);
    const res = await sessions.recordEvent(db, { status: "blocked", paneId: "p5", machineId: "" });
    expect(res.linked).toBe(false);
  });

  describe("agent events", () => {
    const link = () =>
      sessions.linkForUser(db, "u1", {
        pane_id: "m1~p6",
        workspace: "acme",
        issue_id: I1,
        agent: "omp",
      });
    const setSettings = (v: { on_blocked?: sessions.Reaction; on_done?: sessions.Reaction }) =>
      sessions.updateSettings(db, "ws-a", v);
    const issueState = async () =>
      (await db.select().from(schema.issues).where(eq(schema.issues.id, I1)))[0]!.stateId;

    it("ignores events for unlinked panes", async () => {
      const res = await sessions.recordEvent(db, { status: "done", paneId: "zz", machineId: "m1" });
      expect(res).toEqual({ linked: false, action: "none" });
    });

    it("defaults: blocked comments once per cooldown, done only updates state, no state change", async () => {
      await link();
      const done = await sessions.recordEvent(db, {
        status: "done",
        paneId: "p6",
        machineId: "m1",
        detail: "Shipped",
      });
      expect(done).toEqual({ linked: true, action: "none" });
      let [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
      expect(row!.state).toBe("done");
      expect(await comments(I1)).toHaveLength(0);

      const blocked = {
        status: "blocked" as const,
        paneId: "p6",
        machineId: "m1",
        detail: "Which db?",
      };
      expect((await sessions.recordEvent(db, blocked)).action).toBe("comment");
      expect((await sessions.recordEvent(db, blocked)).action).toBe("none"); // cooldown
      const posted = await comments(I1);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.commentHtml).toContain("needs you: Which db?");
      expect(posted[0]!.actorId).toBe("u1");
      [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
      expect(row!.state).toBe("blocked");
      expect(await issueState()).toBe("st-prog");
    });

    it("suggest stores a state and says so; auto moves the issue; both leave finished issues alone", async () => {
      await link();
      await setSettings({ on_done: "suggest", on_blocked: "auto" });
      expect(
        (await sessions.recordEvent(db, { status: "done", paneId: "p6", machineId: "m1" })).action,
      ).toBe("suggest");
      let [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
      expect(row!.suggestedStateId).toBe("st-review");
      expect((await comments(I1))[0]!.commentHtml).toContain(
        "Suggested state: <strong>Need Review",
      );
      expect(await issueState()).toBe("st-prog");

      expect(
        (await sessions.recordEvent(db, { status: "blocked", paneId: "p6", machineId: "m1" }))
          .action,
      ).toBe("auto");
      expect(await issueState()).toBe("st-needs");
      const acts = await db.select().from(schema.issueActivities);
      expect(acts.some((a) => a.field === "state" && a.newValue === "Needs You")).toBe(true);

      await db.update(schema.issues).set({ stateId: "st-done" }).where(eq(schema.issues.id, I1));
      [row] = await sessions.list(db, { workspaceIds: ["ws-a"] });
      await db.update(schema.agentSessions).set({ lastNotifiedAt: null, lastNotifiedState: null });
      expect(
        (await sessions.recordEvent(db, { status: "blocked", paneId: "p6", machineId: "m1" }))
          .action,
      ).toBe("comment");
      expect(await issueState()).toBe("st-done");
    });

    it("settings default off for state changes and validate values", async () => {
      expect(await sessions.getSettings(db, "ws-a")).toEqual({
        onBlocked: "comment",
        onDone: "off",
      });
      expect(await sessions.updateSettings(db, "ws-a", { on_done: "comment" })).toEqual({
        onBlocked: "comment",
        onDone: "comment",
      });
      expect(sessions.settingsSchema.safeParse({ on_done: "yolo" }).success).toBe(false);
    });
  });

  describe("agent threads (ATUR-11)", () => {
    const linkThread = (over: Partial<sessions.LinkInput> = {}) =>
      sessions.linkPane(db, {
        kind: "thread",
        machineId: "m1",
        paneId: "4242",
        workspaceId: "ws-a",
        projectId: "pr-a",
        issueId: I1,
        agent: "codex",
        source: "manual",
        state: "working",
        linkedById: "u1",
        ...over,
      });
    const issueState = async () =>
      (await db.select().from(schema.issues).where(eq(schema.issues.id, I1)))[0]!.stateId;
    const history = (records: unknown[]) => {
      const paths: string[] = [];
      const get = async (path: string) => {
        paths.push(path);
        return { records, moreBefore: false };
      };
      return { paths, get };
    };
    const TURN = [
      { seq: 1, time: 1, event: { kind: "prompt", text: "Work on APP-7" } },
      { seq: 2, time: 2, event: { kind: "text", item: "m1", text: "Looking." } },
      { seq: 5, time: 5, event: { kind: "turnDiff", diff: "diff --git a/x b/x\n+<b>" } },
      { seq: 6, time: 6, event: { kind: "text", item: "m2", text: "Fixed the login & tests." } },
      { seq: 7, time: 7, event: { kind: "turnFinished", outcome: "completed" } },
    ];
    const done = { thread_id: "4242", status: "done" as const, agent: "codex", turn_seq: 7 };
    const thread = (event: Parameters<typeof sessions.recordThreadEvent>[3], get: never) =>
      sessions.recordThreadEvent(db, "m1", "u1", event, get);

    it("issueForUser resolves by uuid for members and refuses others", async () => {
      const found = await sessions.issueForUser(db, "u1", I1);
      expect(found).toMatchObject({
        key: "APP-7",
        slug: "acme",
        workspaceId: "ws-a",
        url: `https://app.diatur.com/acme/projects/pr-a/issues/7`,
      });
      expect((await sessions.issueForUser(db, "u1", "app-8", "acme")).issue.id).toBe(I2);
      await expectStatus(() => sessions.issueForUser(db, "u2", I1), 403);
      await expectStatus(() => sessions.issueForUser(db, "u1", "APP-7"), 404);
      await expectStatus(() => sessions.issueForUser(db, "u1", "nope", "acme"), 404);
    });

    it("by default a finished turn only records the state; blocked comments name the thread", async () => {
      await linkThread();
      const h = history(TURN);
      await thread(done, h.get as never);
      expect(h.paths).toEqual([]);
      expect(await comments(I1)).toHaveLength(0);
      let [row] = await sessions.list(db, { workspaceIds: ["ws-a"], issueId: I1 });
      expect(row).toMatchObject({ paneId: "m1~4242", state: "done", kind: "thread" });
      await thread(
        { thread_id: "4242", status: "blocked", approval_title: "rm -rf build" },
        h.get as never,
      );
      const posted = await comments(I1);
      expect(posted[0]!.commentHtml).toContain("codex (thread 4242) needs you: rm -rf build");
      [row] = await sessions.list(db, { workspaceIds: ["ws-a"], issueId: I2 });
      expect(row).toBeUndefined();
    });

    it("a thread blocked on a question names the question (bridge 0.6.0)", async () => {
      await linkThread();
      const h = history(TURN);
      await thread(
        {
          thread_id: "4242",
          status: "blocked",
          agent: "codex",
          approval_title: null,
          question_text: "Which database?",
        },
        h.get as never,
      );
      const posted = await comments(I1);
      expect(posted[0]!.commentHtml).toContain("codex (thread 4242) needs you: Which database?");
    });

    it("review: claims the turn, reads it before its end, comments and moves to Need Review once", async () => {
      await linkThread();
      await sessions.updateSettings(db, "ws-a", { on_done: "review" });
      const h = history(TURN);
      await thread(done, h.get as never);
      expect(h.paths).toEqual(["/threads/4242/history?before=8&max=512"]);
      expect(await issueState()).toBe("st-review");
      const [posted] = await comments(I1);
      expect(posted!.actorId).toBe("u1");
      expect(posted!.commentHtml).toContain("Agent codex (thread 4242) finished a turn.");
      expect(posted!.commentHtml).toContain("<p>Fixed the login &amp; tests.</p>");
      expect(posted!.commentHtml).toContain(
        '<pre><code class="language-diff">diff --git a/x b/x\n+&lt;b&gt;</code></pre>',
      );
      expect(posted!.commentHtml).toContain("Moved to <strong>Need Review</strong>");
      const acts = await db.select().from(schema.issueActivities);
      expect(acts.some((a) => a.field === "state" && a.newValue === "Need Review")).toBe(true);

      // The same turn again, even delivered twice at once: no read, no comment.
      await Promise.all([thread(done, h.get as never), thread(done, h.get as never)]);
      expect(h.paths).toHaveLength(1);
      expect(await comments(I1)).toHaveLength(1);

      // The next turn posts again; the issue, now in review, stays there.
      const next = history([
        ...TURN,
        { seq: 8, time: 8, event: { kind: "prompt", text: "Also the docs" } },
        { seq: 9, time: 9, event: { kind: "text", item: "m3", text: "Docs updated." } },
        { seq: 10, time: 10, event: { kind: "turnFinished", outcome: "completed" } },
      ]);
      await thread({ ...done, turn_seq: 10 }, next.get as never);
      const all = await comments(I1);
      expect(all).toHaveLength(2);
      const second = all.find((c) => c.commentHtml?.includes("Docs updated."))!;
      expect(second.commentHtml).toContain("No file changes in this turn.");
      expect(second.commentHtml).not.toContain("Moved to");
    });

    it("review: a failed turn comments why without moving; an interrupted one posts nothing", async () => {
      await linkThread();
      await sessions.updateSettings(db, "ws-a", { on_done: "review" });
      const end = (outcome: string, reason?: string) =>
        history([
          { seq: 1, time: 1, event: { kind: "prompt", text: "go" } },
          { seq: 2, time: 2, event: { kind: "turnFinished", outcome, reason } },
        ]);
      await thread({ ...done, turn_seq: 2 }, end("interrupted").get as never);
      expect(await comments(I1)).toHaveLength(0);
      await thread({ ...done, turn_seq: 3 }, end("failed", "The agent exited").get as never);
      const [posted] = await comments(I1);
      expect(posted!.commentHtml).toContain("the turn failed: The agent exited");
      expect(await issueState()).toBe("st-prog");
    });

    it("review: an issue not in progress gets the comment but stays put", async () => {
      await state("st-todo", "Todo", "unstarted", "todo");
      await db.update(schema.issues).set({ stateId: "st-todo" }).where(eq(schema.issues.id, I1));
      await linkThread();
      await sessions.updateSettings(db, "ws-a", { on_done: "review" });
      await thread(done, history(TURN).get as never);
      expect(await issueState()).toBe("st-todo");
      expect((await comments(I1))[0]!.commentHtml).not.toContain("Moved to");
    });

    it("review without the turn (bridge offline, old bridge) comments once per cooldown, no move", async () => {
      await linkThread();
      await sessions.updateSettings(db, "ws-a", { on_done: "review" });
      const offline = async () => null;
      const old = { thread_id: "4242", status: "done" as const };
      await thread(old, offline as never);
      await thread(old, offline as never);
      const posted = await comments(I1);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.commentHtml).toContain("finished a turn.");
      expect(await issueState()).toBe("st-prog");
    });

    it("only the machine owner's own thread row reacts: never claim, bare or foreign rows", async () => {
      await sessions.updateSettings(db, "ws-a", { on_done: "review" });
      // u2 claims "pane 4242" bare, and a pane on u1's machine m1 (refused: not theirs).
      await sessions.linkFromComment(
        db,
        { id: I1, projectId: "pr-a", workspaceId: "ws-a" },
        "u2",
        "Picked up by x (pane 4242)",
      );
      await sessions.linkFromComment(
        db,
        { id: I1, projectId: "pr-a", workspaceId: "ws-a" },
        "u2",
        "Picked up by x (pane m1~4243)",
      );
      const rows = await db.select().from(schema.agentSessions);
      expect(rows.map((r) => [r.machineId, r.paneId])).toEqual([["", "4242"]]);
      // A row on m1 linked by someone else (e.g. from before the fix).
      await db.insert(schema.agentSessions).values({
        ...rows[0]!,
        id: "foreign",
        machineId: "m1",
        paneId: "4243",
        kind: "thread",
        linkedById: "u2",
      });
      const h = history(TURN);
      for (const id of ["4242", "4243"]) {
        await thread({ ...done, thread_id: id }, h.get as never);
        await thread({ thread_id: id, status: "blocked", approval_title: "x" }, h.get as never);
      }
      expect(h.paths).toEqual([]);
      expect(await comments(I1)).toHaveLength(0);
      const after = await db.select().from(schema.agentSessions);
      expect(after.find((r) => r.id === rows[0]!.id)?.machineId).toBe("");
      expect(after.every((r) => r.state !== "done")).toBe(true);
      // A pane event from u1's machine doesn't adopt u2's bare row either.
      await sessions.recordEvent(db, {
        status: "done",
        paneId: "4242",
        machineId: "m1",
        owner: "u1",
      });
      expect(
        (await db.select().from(schema.agentSessions)).find((r) => r.id === rows[0]!.id),
      ).toMatchObject({ machineId: "", state: "working" });

      // u1 can still link u1's own thread 4242 on m1, next to u2's bare row.
      await sessions.assertCanRelink(db, "u1", "m1", "4242", "ws-a");
      const mine = await linkThread();
      expect(mine.id).not.toBe(rows[0]!.id);
      await thread(done, h.get as never);
      expect(await comments(I1)).toHaveLength(1);
    });

    it("link_session_issue refuses another user's machine", async () => {
      await expectStatus(
        () => sessions.linkForUser(db, "u1", { pane_id: "m9~5", workspace: "acme", issue_id: I1 }),
        403,
      );
      await expectStatus(
        () =>
          sessions.linkForUser(
            db,
            "u1",
            { pane_id: "m9~5", workspace: "acme", issue_id: I1 },
            "mcp",
            async () => false,
          ),
        403,
      );
    });

    it("review state: started issues only; by name first, else a started state named like review", async () => {
      const issue = (await db.select().from(schema.issues).where(eq(schema.issues.id, I1)))[0]!;
      expect(await sessions.reviewState(db, issue)).toEqual({
        id: "st-review",
        name: "Need Review",
      });
      await db.delete(schema.states).where(eq(schema.states.id, "st-review"));
      await state("st-qa", "In Review", "started", "qa");
      expect(await sessions.reviewState(db, issue)).toEqual({ id: "st-qa", name: "In Review" });
      expect(await sessions.reviewState(db, { ...issue, stateId: "st-done" })).toBeNull();
      expect(await sessions.reviewState(db, { ...issue, stateId: "st-qa" })).toBeNull();
      expect(await sessions.reviewState(db, { ...issue, stateId: null })).toBeNull();
    });

    it("settings accept review for done only", () => {
      expect(sessions.settingsSchema.safeParse({ on_done: "review" }).success).toBe(true);
      expect(sessions.settingsSchema.safeParse({ on_blocked: "review" }).success).toBe(false);
    });
  });

  describe("MCP tools", () => {
    it("are advertised", () => {
      const names = TOOLS.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining(["get_session_issue", "list_agent_sessions", "link_session_issue"]),
      );
    });

    it("link, look up by pane and session, list per workspace", async () => {
      const call = (name: string, params: Record<string, unknown>) =>
        handleTool(db, env, name, params, "u1") as Promise<any>;
      const linked = await call("link_session_issue", {
        workspace: "acme",
        issue_id: "APP-7",
        pane_id: "p8",
        session_id: "sess-8",
      });
      expect(linked.session).toMatchObject({ source: "mcp", paneId: "p8" });
      const byPane = await call("get_session_issue", { pane_id: "p8" });
      expect(byPane.session.issue.key).toBe("APP-7");
      const bySession = await call("get_session_issue", { session_id: "sess-8" });
      expect(bySession.session.paneId).toBe("p8");
      expect((await call("get_session_issue", { pane_id: "nope" })).session).toBeNull();
      expect((await call("list_agent_sessions", { workspace: "acme" })).sessions).toHaveLength(1);
      await expectStatus(() => call("list_agent_sessions", { workspace: "other" }), 403);
      await expectStatus(() => call("get_session_issue", {}), 400);
    });

    it("an MCP add_comment claim links the pane", async () => {
      await handleTool(
        db,
        env,
        "add_comment",
        {
          workspace: "acme",
          project_id: "pr-a",
          issue_id: I2,
          comment_html: "Picked up by omp (pane p10).",
        },
        "u1",
      );
      const [row] = await sessions.list(db, { workspaceIds: ["ws-a"], panes: ["p10"] });
      expect(row!.issue.id).toBe(I2);
    });
  });
});
