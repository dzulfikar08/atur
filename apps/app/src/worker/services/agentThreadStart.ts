import { v4 as uuid } from "uuid";
import type { Env } from "../lib/env";
import type { DbClient } from "../db/index";
import * as schema from "../db/schema";
import { relayStub } from "../lib/relay";
import { prefixPaneId, type RelayOnlineMachine, type RelayResponse } from "../lib/relayProtocol";
import * as sessions from "./agentSessions";
import { issueLink, issuePrompt } from "./threadTurn";

// Starting and prompting agent threads on a user's machine through their
// BridgeRelay DO, shared by the /api/threads routes and automations (ATUR-12).
// The caller has checked that the machine is the user's.

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** ` key=value` pairs for an audit row; values that are not short strings are left out. */
export function auditDetail(fields: Record<string, unknown>): string {
  let out = "";
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string" && value !== "") out += ` ${key}=${value.slice(0, 256)}`;
  }
  return out;
}

/** A pane_audit row for a thread action; never fails the action. */
export async function auditThread(db: DbClient, userId: string, action: string): Promise<void> {
  const now = Date.now();
  try {
    await db.insert(schema.paneAudit).values({
      id: uuid(),
      userId,
      paneId: action,
      attachedAt: now,
      detachedAt: now,
    });
  } catch (err) {
    console.error("pane_audit insert failed:", err);
  }
}

/** One request to a machine's bridge; null when the relay or machine is unreachable. */
export async function callBridge(
  env: Env,
  userId: string,
  machineId: string,
  method: "GET" | "POST",
  path: string,
  body?: string,
): Promise<RelayResponse | null> {
  const stub = relayStub(env, userId);
  if (!stub) return null;
  try {
    return await stub.request(machineId, {
      method,
      path,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(body),
          }),
    });
  } catch {
    return null;
  }
}

/** The ids of the user's machines connected to the relay now. */
export async function onlineMachineIds(env: Env, userId: string): Promise<Set<string>> {
  const stub = relayStub(env, userId);
  if (!stub) return new Set();
  try {
    return new Set(Object.keys(await stub.onlineMachines()));
  } catch (err) {
    console.error("relay machine list failed:", err);
    return new Set();
  }
}

/** The user's machines connected to the relay now, with what their bridges announced. */
export async function onlineMachines(
  env: Env,
  userId: string,
): Promise<Map<string, RelayOnlineMachine>> {
  const stub = relayStub(env, userId);
  if (!stub) return new Map();
  try {
    return new Map(Object.entries(await stub.onlineMachines()));
  } catch (err) {
    console.error("relay machine list failed:", err);
    return new Map();
  }
}

export const ok = (res: RelayResponse | null): res is RelayResponse =>
  res !== null && res.status >= 200 && res.status < 300;

/** A bridge error body's message, for logs and run records. */
export function bridgeError(res: RelayResponse | null): string {
  if (!res) return "machine unreachable";
  const parsed = parseJson(new TextDecoder().decode(res.body));
  const message = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : "";
  return `bridge answered ${res.status}${message ? `: ${message.slice(0, 300)}` : ""}`;
}

export interface StartInput {
  userId: string;
  machineId: string;
  /** What the bridge takes: agent, access, model?, project?, prompt. `link` is ignored. */
  body: Record<string, unknown>;
  /** The issue the thread works on: it builds the prompt (`body.prompt` is a note) and the link. */
  issue?: sessions.IssueForUser | null;
  /** Audit marker, such as `automation=<id>`. */
  via?: string;
  /**
   * The bridge route: `/threads`, or `/threads/worktree` (body.worktree set),
   * which only bridges with the `thread-worktree` feature know.
   */
  path?: "/threads" | "/threads/worktree";
}

export interface StartResult {
  res: RelayResponse | null;
  /** The bridge's thread summary, when started. */
  thread: Record<string, unknown> | null;
  /** `<machine>~<session>` when started. */
  threadId: string | null;
  /** `/threads/worktree`: the worktree the bridge made (branch, directory, base, commit). */
  worktree: Record<string, unknown> | null;
}

/**
 * Starts a thread, audits it and, with an issue, links it in agent_sessions
 * so its done/blocked events react on the issue.
 */
export async function startThread(env: Env, db: DbClient, input: StartInput): Promise<StartResult> {
  const { userId, machineId, issue } = input;
  const body: Record<string, unknown> = { ...input.body };
  // Links come from an issue the user may see, never from the client as is.
  delete body.link;
  if (issue) {
    const ref = { key: issue.key, name: issue.issue.name, url: issue.url };
    const note = typeof body.prompt === "string" ? body.prompt : null;
    body.prompt = issuePrompt({ ...ref, descriptionHtml: issue.issue.descriptionHtml }, note);
    body.link = issueLink(ref);
  }
  const path = input.path ?? "/threads";
  const res = await callBridge(env, userId, machineId, "POST", path, JSON.stringify(body));
  if (!ok(res)) return { res, thread: null, threadId: null, worktree: null };
  const started = parseJson(new TextDecoder().decode(res.body));
  const thread = isRecord(started) && isRecord(started.thread) ? started.thread : null;
  const worktree = isRecord(started) && isRecord(started.worktree) ? started.worktree : null;
  const session = typeof thread?.id === "string" ? thread.id : null;
  const threadId = session ? prefixPaneId(machineId, session) : null;
  await auditThread(
    db,
    userId,
    `thread-start:${threadId ?? machineId}${auditDetail({
      agent: body.agent,
      access: body.access,
      issue: issue?.key,
      via: input.via,
      worktree: typeof worktree?.branch === "string" ? worktree.branch : undefined,
    })}`,
  );
  if (issue && session) {
    try {
      await sessions.assertCanRelink(db, userId, machineId, session, issue.workspaceId);
      await sessions.linkPane(db, {
        kind: "thread",
        machineId,
        paneId: session,
        workspaceId: issue.workspaceId,
        projectId: issue.issue.projectId,
        issueId: issue.issue.id,
        agent: typeof body.agent === "string" ? body.agent : null,
        cwd: typeof thread?.directory === "string" ? thread.directory : null,
        title: typeof thread?.title === "string" ? thread.title.slice(0, 200) : null,
        source: "manual",
        state: "working",
        linkedById: userId,
      });
    } catch (err) {
      // The thread runs and carries its link; only the issue reactions are lost
      // (also when a stale row of this id sits in a workspace the user can't see).
      console.error(`thread ${threadId} issue link failed:`, err);
    }
  }
  return { res, thread, threadId, worktree };
}

/** Sends a prompt to a thread (it runs after the current turn) and audits it. */
export async function promptThread(
  env: Env,
  db: DbClient,
  input: {
    userId: string;
    machineId: string;
    session: string;
    text: string;
    via?: string;
  },
): Promise<RelayResponse | null> {
  const { userId, machineId, session } = input;
  const res = await callBridge(
    env,
    userId,
    machineId,
    "POST",
    `/threads/${session}/prompt`,
    JSON.stringify({ text: input.text }),
  );
  if (ok(res)) {
    await auditThread(
      db,
      userId,
      `thread-prompt:${prefixPaneId(machineId, session)}${auditDetail({ via: input.via })}`,
    );
  }
  return res;
}
