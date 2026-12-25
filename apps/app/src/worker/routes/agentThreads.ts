import { Hono } from "hono";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Env } from "../lib/env";
import { getDb } from "../db/index";
import { relayStub } from "../lib/relay";
import { prefixPaneId, splitPaneId, type RelayResponse } from "../lib/relayProtocol";
import * as machines from "../services/bridgeMachines";
import * as workspaceRepo from "../repositories/workspaces";
import { requireSignedIn } from "../lib/signedIn";
import * as sessions from "../services/agentSessions";
import { issueLink } from "../services/threadTurn";
import {
  auditDetail,
  auditThread,
  callBridge,
  parseJson as parse,
  startThread,
} from "../services/agentThreadStart";

// Agent threads (ATUR-9): Atur Terminal sessions that drive a coding agent
// through its protocol, on the caller's own machines. Everything goes through
// the caller's BridgeRelay DO to the machine's bridge (apps/bridge/src/threads.ts);
// bodies and the stream's frames pass through untouched, only thread ids are
// namespaced `<machine>~<session>` like relay pane ids. Machine ownership is the
// whole authz, as for relay panes. The env-configured legacy bridge has no
// threads. Thread actions are written to pane_audit (`thread-<action>:<id>`, plus
// agent/access for a start and approval/decision for an answer).
//
// ATUR-11: a thread can work on an Atur issue. POST / with `issue` builds the
// first prompt from the issue and links the thread to it, both on the machine
// (Atur Terminal's ThreadLink, shown in the apps) and in agent_sessions (pane
// id = the thread's session id: thread and terminal sessions share Atur
// Terminal's id space, so they never collide), which makes the thread's
// done/blocked events react on the issue. POST /:id/link re-links or unlinks.
export const agentThreadRoutes = new Hono<{ Bindings: Env }>({ strict: false });

const SESSION = /^[1-9][0-9]{0,19}$/;
const SEQ = /^[0-9]{1,16}$/;
// A prompt may be 1 MiB; JSON escaping grows it.
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const OLD_BRIDGE_ERROR = "this bridge is too old for agent threads; update atur-bridge";
/** A route bridge 0.6.0 added (questions, queue, resume, rewind, settings) on an older bridge. */
const OLD_BRIDGE_ROUTE_ERROR = "Update atur-bridge on your computer";

type Ctx = Context<{ Bindings: Env }>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function relay(c: Ctx) {
  const stub = relayStub(c.env, c.get("user").sub);
  if (!stub) throw new HTTPException(502, { message: "execution plane unreachable" });
  return stub;
}

/** A thread on one of the caller's machines: `<machine>~<session>`. */
async function ownedThread(
  c: Ctx,
  id: string,
): Promise<{ machine: machines.BridgeMachine; session: string }> {
  const split = splitPaneId(id);
  if (!split || !SESSION.test(split.paneId)) {
    throw new HTTPException(404, { message: "thread not found" });
  }
  const machine = await machines.findOwned(getDb(c.env.DB), c.get("user").sub, split.machineId);
  if (!machine) throw new HTTPException(403, { message: "not one of your machines" });
  return { machine, session: split.paneId };
}

async function call(
  c: Ctx,
  machineId: string,
  method: "GET" | "POST",
  path: string,
  body?: string,
): Promise<RelayResponse | null> {
  relay(c);
  return callBridge(c.env, c.get("user").sub, machineId, method, path, body);
}

/**
 * The bridge's reply as the client's; `rewrite` maps a successful JSON body.
 * `oldBridge` is the 501 message when the bridge lacks the route (its generic
 * 404, never a thread's "not found").
 */
function reply(
  c: Ctx,
  res: RelayResponse | null,
  rewrite?: (body: Record<string, unknown>) => unknown,
  oldBridge = OLD_BRIDGE_ERROR,
): Response {
  if (!res) return c.json({ error: "execution plane unreachable" }, 502);
  const text = new TextDecoder().decode(res.body);
  const parsed = parse(text);
  // A bridge without thread routes answers its generic 404.
  if (res.status === 404 && isRecord(parsed) && parsed.error === "not found") {
    return c.json({ error: oldBridge }, 501);
  }
  if (res.status >= 200 && res.status < 300 && rewrite && isRecord(parsed)) {
    return c.json(rewrite(parsed) as Record<string, unknown>, res.status as 200);
  }
  return new Response(text, {
    status: res.status,
    headers: { "content-type": "application/json" },
  });
}

/** A bridge-local thread summary as the client sees it; `parent` (bridge 0.6.0) is namespaced too. */
function prefixThread(machineId: string, thread: unknown): unknown {
  if (!isRecord(thread) || typeof thread.id !== "string") return null;
  return {
    ...thread,
    id: prefixPaneId(machineId, thread.id),
    ...(typeof thread.parent === "string"
      ? { parent: prefixPaneId(machineId, thread.parent) }
      : {}),
  };
}

async function readBody(c: Ctx): Promise<string> {
  const text = await c.req.text();
  if (text.length > MAX_BODY_BYTES) throw new HTTPException(413, { message: "body too large" });
  if (text.trim() === "") return "{}";
  if (!isRecord(parse(text))) throw new HTTPException(400, { message: "JSON body required" });
  return text;
}

// Every connected machine's threads, agents and projects. A machine that is
// offline is left out; one that fails or has no threads is listed unsupported.
agentThreadRoutes.get("/", async (c) => {
  const user = c.get("user");
  const owned = await machines.listActive(getDb(c.env.DB), user.sub);
  const stub = owned.length > 0 ? relayStub(c.env, user.sub) : null;
  if (!stub) return c.json({ threads: [], machines: [] });
  let online: Record<string, unknown>;
  try {
    online = await stub.onlineMachines();
  } catch (err) {
    console.error("relay machine list failed:", err);
    online = {};
  }
  const listed = await Promise.all(
    owned
      .filter((m) => online[m.id])
      .map(async (machine) => {
        let body: Record<string, unknown> | null = null;
        try {
          const res = await stub.request(machine.id, {
            method: "GET",
            path: "/threads",
          });
          const parsed = res.status === 200 ? parse(new TextDecoder().decode(res.body)) : null;
          body = isRecord(parsed) ? parsed : null;
        } catch {
          /* one machine failing never fails the rest */
        }
        const supported = body?.supported === true;
        return {
          threads: supported && Array.isArray(body?.threads) ? body.threads : [],
          machine: {
            machine: machine.id,
            name: machine.name,
            supported,
            projects: supported && Array.isArray(body?.projects) ? body.projects : [],
            agents: supported && Array.isArray(body?.agents) ? body.agents : [],
          },
        };
      }),
  );
  return c.json({
    threads: listed.flatMap((l) =>
      l.threads.map((t) => prefixThread(l.machine.machine, t)).filter((t) => t !== null),
    ),
    machines: listed.map((l) => l.machine),
  });
});

/** Two timestamps name the same instant (ISO strings may differ in form). */
function sameInstant(a: string, b: string | null): boolean {
  if (b === null) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isNaN(ta) || Number.isNaN(tb) ? a === b : ta === tb;
}

const optionalText = (body: Record<string, unknown>, key: string): string | null => {
  const value = body[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string")
    throw new HTTPException(400, { message: `${key} must be a string` });
  return value;
};

// New thread on one of the caller's machines; the body minus `machine` goes to
// the bridge. With `issue` (uuid; or uuid / KEY-12 with `workspace`), the first
// prompt is built from the issue (`prompt` is then an optional note) and the
// thread is linked to it.
agentThreadRoutes.post("/", async (c) => {
  requireSignedIn(c, "start agent threads");
  const user = c.get("user");
  const db = getDb(c.env.DB);
  const body = parse(await readBody(c));
  if (!isRecord(body)) throw new HTTPException(400, { message: "JSON body required" });
  const {
    machine: machineId,
    issue: issueRef,
    workspace,
    issue_updated_at: shownUpdatedAt,
    ...rest
  } = body;
  if (typeof machineId !== "string" || machineId === "") {
    throw new HTTPException(400, { message: "machine is required" });
  }
  const machine = await machines.findOwned(db, user.sub, machineId);
  if (!machine) throw new HTTPException(403, { message: "not one of your machines" });
  let linked: sessions.IssueForUser | null = null;
  if (issueRef !== undefined && issueRef !== null && issueRef !== "") {
    if (typeof issueRef !== "string")
      throw new HTTPException(400, { message: "issue must be a string" });
    if (workspace !== undefined && workspace !== null && typeof workspace !== "string") {
      throw new HTTPException(400, { message: "workspace must be a string" });
    }
    linked = await sessions.issueForUser(db, user.sub, issueRef, workspace);
    // The prompt is the issue the user looked at: refuse one edited since.
    if (typeof shownUpdatedAt !== "string" || shownUpdatedAt === "") {
      throw new HTTPException(400, {
        message: "issue_updated_at is required with issue",
      });
    }
    if (!sameInstant(shownUpdatedAt, linked.issue.updatedAt)) {
      throw new HTTPException(409, {
        message: "the issue changed since you opened it; reload it and start again",
      });
    }
    // With an issue the prompt is an optional note.
    optionalText(rest, "prompt");
  }
  const { res } = await startThread(c.env, db, {
    userId: user.sub,
    machineId: machine.id,
    body: rest,
    issue: linked,
  });
  return reply(c, res, (b) => ({
    ...b,
    thread: prefixThread(machine.id, b.thread),
  }));
});

// Link a thread to an issue ({issue, workspace?}) or unlink it ({issue: null}):
// on the machine (SetLink, so the apps show it) and in agent_sessions.
agentThreadRoutes.post("/:id/link", async (c) => {
  requireSignedIn(c, "link agent threads");
  const user = c.get("user");
  const db = getDb(c.env.DB);
  const id = c.req.param("id");
  const { machine, session } = await ownedThread(c, id);
  const body = parse(await readBody(c));
  if (!isRecord(body) || !Object.hasOwn(body, "issue")) {
    throw new HTTPException(400, {
      message: "issue is required (null unlinks)",
    });
  }
  const ref = body.issue;
  if (ref !== null && (typeof ref !== "string" || ref === "")) {
    throw new HTTPException(400, {
      message: "issue must be an issue id or null",
    });
  }
  const workspace = optionalText(body, "workspace");
  const linked = ref === null ? null : await sessions.issueForUser(db, user.sub, ref, workspace);
  if (linked) {
    await sessions.assertCanRelink(db, user.sub, machine.id, session, linked.workspaceId);
  }
  const link = linked
    ? issueLink({ key: linked.key, name: linked.issue.name, url: linked.url })
    : null;
  const res = await call(
    c,
    machine.id,
    "POST",
    `/threads/${session}/link`,
    JSON.stringify({ link }),
  );
  if (!res || res.status < 200 || res.status >= 300) return reply(c, res);
  let wire: sessions.AgentSessionWire | null = null;
  if (linked) {
    await sessions.linkPane(db, {
      kind: "thread",
      machineId: machine.id,
      paneId: session,
      workspaceId: linked.workspaceId,
      projectId: linked.issue.projectId,
      issueId: linked.issue.id,
      source: "manual",
      linkedById: user.sub,
    });
    const rows = await sessions.list(db, {
      workspaceIds: [linked.workspaceId],
      panes: [id],
    });
    wire = rows.find((r) => r.machineId === machine.id && r.localPaneId === session) ?? null;
  } else {
    // Only a link the caller can see is removed.
    const visible = await sessions.list(db, {
      workspaceIds: await workspaceRepo.listIdsByUser(db, user.sub),
      panes: [id],
    });
    if (visible.some((r) => r.machineId === machine.id && r.localPaneId === session)) {
      await sessions.unlinkPane(db, machine.id, session, true);
    }
  }
  await auditThread(
    db,
    user.sub,
    `thread-link:${id}${auditDetail({ issue: linked?.key ?? "none" })}`,
  );
  return c.json({ ok: true, link, session: wire });
});

// A thread's live stream, relayed verbatim through the DO (no audit row: read-only).
agentThreadRoutes.get("/stream", async (c) => {
  const id = c.req.query("thread");
  if (!id) throw new HTTPException(400, { message: "thread is required" });
  const after = c.req.query("after");
  if (after !== undefined && after !== "" && !SEQ.test(after)) {
    throw new HTTPException(400, { message: "after must be a record number" });
  }
  // The relay answers with a WebSocket; without an upgrade workerd would 500.
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    throw new HTTPException(426, { message: "websocket upgrade required" });
  }
  const { machine, session } = await ownedThread(c, id);
  const stub = relay(c);
  // after=0 means "from the start", the same as none.
  const resume = after && Number(after) > 0 ? `&after=${after}` : "";
  const path = `/thread?session=${session}${resume}`;
  const query = new URLSearchParams({ machine: machine.id, path });
  let upgrade: Response | null = null;
  try {
    upgrade = await stub.fetch(`https://relay/client?${query}`, {
      headers: { Upgrade: "websocket" },
    });
  } catch {
    /* unreachable, below */
  }
  // Rewrap: a stub's Response has immutable headers that cors would trip over.
  if (upgrade?.status === 101 && upgrade.webSocket) {
    return new Response(null, { status: 101, webSocket: upgrade.webSocket });
  }
  if (!upgrade) return c.json({ error: "execution plane unreachable" }, 502);
  return new Response(upgrade.body, {
    status: upgrade.status,
    headers: {
      "content-type": upgrade.headers.get("content-type") ?? "application/json",
    },
  });
});

agentThreadRoutes.get("/:id/history", async (c) => {
  const { machine, session } = await ownedThread(c, c.req.param("id"));
  const query = new URLSearchParams();
  for (const key of ["before", "max"]) {
    const value = c.req.query(key);
    if (value === undefined || value === "") continue;
    if (!SEQ.test(value)) throw new HTTPException(400, { message: `${key} must be a number` });
    query.set(key, value);
  }
  const qs = query.size > 0 ? `?${query}` : "";
  return reply(c, await call(c, machine.id, "GET", `/threads/${session}/history${qs}`));
});

/** An image's name in a thread: the lowercase hex SHA-256 Atur Terminal stores it under. */
const IMAGE_HASH = /^[0-9a-f]{64}$/;

// An image a thread's records refer to, as WebP; `?thumbnail=1` for at most
// 480 pixels a side. A read, like history: API keys may use it.
agentThreadRoutes.get("/:id/images/:hash", async (c) => {
  const { machine, session } = await ownedThread(c, c.req.param("id"));
  const hash = c.req.param("hash");
  if (!IMAGE_HASH.test(hash)) throw new HTTPException(400, { message: "invalid image hash" });
  const qs = c.req.query("thumbnail") === "1" ? "?thumbnail=1" : "";
  const res = await call(c, machine.id, "GET", `/threads/${session}/images/${hash}${qs}`);
  if (!res || res.status !== 200) return reply(c, res);
  return new Response(res.body, {
    headers: {
      "content-type": "image/webp",
      // Named by its content, and only for this user.
      "cache-control": "private, max-age=31536000, immutable",
    },
  });
});

for (const action of ["prompt", "interrupt", "answer"] as const) {
  agentThreadRoutes.post(`/:id/${action}`, async (c) => {
    // Stopping is always allowed; driving the agent needs a signed-in session.
    if (action !== "interrupt") requireSignedIn(c, "prompt or answer agent threads");
    const id = c.req.param("id");
    const { machine, session } = await ownedThread(c, id);
    const body = await readBody(c);
    const res = await call(c, machine.id, "POST", `/threads/${session}/${action}`, body);
    if (res && res.status >= 200 && res.status < 300) {
      const sent = action === "answer" ? parse(body) : null;
      const extra = isRecord(sent)
        ? auditDetail({ approval: sent.approval, decision: sent.decision })
        : "";
      await auditThread(getDb(c.env.DB), c.get("user").sub, `thread-${action}:${id}${extra}`);
    }
    return reply(c, res);
  });
}

/** What a pane_audit row names of a 0.6.0 action's body: a few short strings, never text. */
function newerAuditDetail(action: string, body: unknown): string {
  if (!isRecord(body)) return "";
  const flag = (v: unknown) => (typeof v === "boolean" ? String(v) : undefined);
  switch (action) {
    case "question":
      return auditDetail({
        question: body.question,
        answer: body.answers === null ? "declined" : "answered",
      });
    case "queue":
      return auditDetail({ id: body.id, action: body.action });
    case "rewind":
      return auditDetail({
        prompt: typeof body.prompt === "number" ? String(body.prompt) : undefined,
        files: flag(body.restore_files),
        text: typeof body.text === "string" && body.text !== "" ? "yes" : undefined,
      });
    case "settings":
      return auditDetail({
        model: body.model === null ? "default" : body.model,
        effort: body.effort === null ? "default" : body.effort,
        fast: flag(body.fast),
        access: body.access,
        plan: flag(body.plan),
      });
    default:
      return "";
  }
}

// Bridge 0.6.0 (Atur Terminal 2.3.0): answer a question, change the queue, let a
// held thread go on, rewind, change settings. Driving the agent: signed-in only,
// audited like an answer. A bridge before 0.6.0 answers its generic 404: 501.
for (const action of ["question", "queue", "resume", "rewind", "settings"] as const) {
  agentThreadRoutes.post(`/:id/${action}`, async (c) => {
    requireSignedIn(c, "drive agent threads");
    const id = c.req.param("id");
    const { machine, session } = await ownedThread(c, id);
    const body = await readBody(c);
    const res = await call(c, machine.id, "POST", `/threads/${session}/${action}`, body);
    if (res && res.status >= 200 && res.status < 300) {
      await auditThread(
        getDb(c.env.DB),
        c.get("user").sub,
        `thread-${action}:${id}${newerAuditDetail(action, parse(body))}`,
      );
    }
    return reply(c, res, undefined, OLD_BRIDGE_ROUTE_ERROR);
  });
}
