// Agent terminal <-> Atur issue links (table agent_sessions).
//
// A link says "the agent in this pane is working on this issue". Sources, from
// strongest to weakest evidence of intent: the claim comment convention
// (AGENTS.md "Picked up by <agent> (pane <id>)"), an explicit link (UI / MCP
// link_session_issue), and the atur-usage hook's detection from the session's
// MCP calls. State follows the bridge's agent events (done / blocked) and,
// per workspace setting, reacts on the issue (comment, suggested state, or an
// automatic state change; default is a comment on "blocked" only).
import { z } from "zod";
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { HTTPException } from "hono/http-exception";
import type { DbClient } from "../db/index";
import * as schema from "../db/schema";
import type { AgentEvent } from "./agentPush";
import { splitPaneId } from "../lib/relayProtocol";
import * as workspaceRepo from "../repositories/workspaces";
import * as memberRepo from "../repositories/members";
import * as commentsRepo from "../repositories/comments";
import * as issuesRepo from "../repositories/issues";
import * as activitiesRepo from "../repositories/activities";
import * as machines from "./bridgeMachines";
import { fetchTurnReport, turnCommentHtml, type BridgeGet, type TurnReport } from "./threadTurn";

export const SESSION_STATES = ["working", "done", "blocked", "idle", "unknown"] as const;
export type SessionState = (typeof SESSION_STATES)[number];
export const LINK_SOURCES = ["claim_comment", "usage_hook", "mcp", "manual"] as const;
export type LinkSource = (typeof LINK_SOURCES)[number];
export const REACTIONS = ["off", "comment", "suggest", "auto"] as const;
export type Reaction = (typeof REACTIONS)[number];
/**
 * On "done" also `review`: move the issue to the project's review state and
 * comment; for an agent thread (ATUR-11) the comment carries the turn's diff
 * and final reply, once per turn.
 */
export const DONE_REACTIONS = [...REACTIONS, "review"] as const;
export type DoneReaction = (typeof DONE_REACTIONS)[number];

export const APP_URL = "https://app.diatur.com";
/** A comment per (session, state) at most this often: turns end many times per task. */
const NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;
/** Rows not touched for this long no longer count as "active". */
export const ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface AgentSessionIssue {
  id: string;
  key: string;
  name: string;
  projectId: string;
  workspaceSlug: string;
  stateId: string | null;
  stateKey: string | null;
  stateName: string | null;
  stateGroup: string | null;
  priority: string | null;
  url: string;
}

export interface AgentSessionWire {
  id: string;
  /** Client-facing id: `<machine>~<local>` for a relay machine, else the bridge-local id. */
  paneId: string;
  machineId: string | null;
  localPaneId: string;
  sessionId: string | null;
  /** "thread" for an agent thread (paneId is then the thread id), else "pane". */
  kind: SessionKind;
  agent: string | null;
  state: SessionState;
  stateAt: number;
  source: LinkSource;
  linkedAt: number;
  updatedAt: number;
  endedAt: number | null;
  cwd: string | null;
  title: string | null;
  suggestedStateId: string | null;
  issue: AgentSessionIssue;
}

// ── Pane id helpers ───────────────────────────────────────────────────────

/** Split a client-facing pane id (optionally with an explicit machine id) into the stored key. */
export function paneKey(
  paneId: string,
  machineId?: string | null,
): { machineId: string; paneId: string } {
  const split = splitPaneId(paneId);
  if (split) return split;
  return { machineId: machineId ?? "", paneId };
}

export const clientPaneId = (machineId: string, paneId: string): string =>
  machineId ? `${machineId}~${paneId}` : paneId;

/**
 * Session id from an agent transcript path (omp: `<timestamp>_<uuid>.jsonl`):
 * the part after the first underscore, without the extension. The bridge and
 * the atur-usage hook derive it the same way so their reports meet.
 */
export function sessionIdFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const base = path
    .split("/")
    .pop()!
    .replace(/\.jsonl?$/i, "");
  const id = base.includes("_") ? base.slice(base.indexOf("_") + 1) : base;
  return id || null;
}

// ── Claim comment ─────────────────────────────────────────────────────────

const CLAIM = /Picked up by\s+(.+?)\s*\(\s*pane\s+([^\s)]+)\s*\)/i;

function htmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ");
}

/** The agent and pane id of a "Picked up by <agent> (pane <id>)" claim, or null. */
export function parseClaim(html: string): { agent: string; paneId: string } | null {
  const m = CLAIM.exec(htmlToText(html));
  if (!m) return null;
  const paneId = m[2]!.replace(/[.,;:]+$/, "");
  if (!paneId || paneId.startsWith("<")) return null; // an unfilled template placeholder
  return { agent: m[1]!.trim().slice(0, 64), paneId: paneId.slice(0, 128) };
}

/** Best-effort: link the pane named by a claim comment to the issue it was posted on. */
export async function linkFromComment(
  db: DbClient,
  issue: { id: string; projectId: string; workspaceId: string },
  actorId: string,
  commentHtml: string,
): Promise<void> {
  const claim = parseClaim(commentHtml);
  if (!claim) return;
  try {
    const key = paneKey(claim.paneId);
    // A claim names a pane on one of the author's machines, or a bare pane id.
    if (key.machineId && !(await machines.findOwned(db, actorId, key.machineId))) return;
    await linkPane(db, {
      ...key,
      workspaceId: issue.workspaceId,
      projectId: issue.projectId,
      issueId: issue.id,
      agent: claim.agent,
      source: "claim_comment",
      state: "working",
      linkedById: actorId,
    });
  } catch (err) {
    console.error("agent session claim link failed:", err);
  }
}

// ── Writes ────────────────────────────────────────────────────────────────

export interface LinkInput {
  machineId: string;
  paneId: string;
  workspaceId: string;
  projectId: string;
  issueId: string;
  sessionId?: string | null;
  agent?: string | null;
  source: LinkSource;
  state?: SessionState;
  cwd?: string | null;
  title?: string | null;
  linkedById?: string | null;
  /** "thread" for an agent thread (ATUR-11); kept as it is when absent. */
  kind?: SessionKind;
}

export type SessionKind = "pane" | "thread";

type Row = typeof schema.agentSessions.$inferSelect;

/**
 * The row for a pane. A row stored without a machine (a bare pane id) matches
 * a machine's pane, and a bare lookup matches a machine's row, only when
 * `owner` linked it: otherwise anyone could claim a pane id on someone else's
 * machine (ATUR-11 review H1). `owner` undefined = the legacy env bridge,
 * which has no owner.
 */
async function findRow(
  db: DbClient,
  machineId: string,
  paneId: string,
  owner?: string | null,
): Promise<Row | null> {
  const rows = await db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.paneId, paneId));
  const linkedByOwner = (r: Row) => owner === undefined || (!!owner && r.linkedById === owner);
  const exact = rows.find((r) => r.machineId === machineId);
  if (exact) return exact;
  if (machineId) return rows.find((r) => r.machineId === "" && linkedByOwner(r)) ?? null;
  const candidates = rows.filter(linkedByOwner);
  return candidates.length === 1 ? candidates[0]! : null;
}

/** The row of exactly this machine's pane (or thread), no fallback. */
async function findExact(db: DbClient, machineId: string, paneId: string): Promise<Row | null> {
  const [row] = await db
    .select()
    .from(schema.agentSessions)
    .where(
      and(eq(schema.agentSessions.machineId, machineId), eq(schema.agentSessions.paneId, paneId)),
    )
    .limit(1);
  return row ?? null;
}

/** Create or replace the link for a pane. The usage hook never overrides a stronger link of the same session. */
export async function linkPane(db: DbClient, input: LinkInput): Promise<Row> {
  const now = Date.now();
  const existing =
    input.kind === "thread"
      ? await findExact(db, input.machineId, input.paneId)
      : await findRow(db, input.machineId, input.paneId, input.linkedById ?? null);
  if (!existing) {
    const row: Row = {
      id: uuid(),
      paneId: input.paneId,
      machineId: input.machineId,
      sessionId: input.sessionId ?? null,
      agent: input.agent ?? null,
      state: input.state ?? "unknown",
      stateAt: now,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      issueId: input.issueId,
      source: input.source,
      kind: input.kind ?? "pane",
      cwd: input.cwd ?? null,
      title: input.title ?? null,
      linkedById: input.linkedById ?? null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
      lastNotifiedState: null,
      lastNotifiedAt: null,
      suggestedStateId: null,
    };
    await db.insert(schema.agentSessions).values(row);
    return row;
  }

  const sameSession =
    !existing.sessionId || !input.sessionId || existing.sessionId === input.sessionId;
  const protectedLink =
    input.source === "usage_hook" &&
    sameSession &&
    existing.endedAt === null &&
    (existing.source === "manual" || existing.source === "claim_comment");
  const sameIssue = existing.issueId === input.issueId;
  const keepIssue = protectedLink && !sameIssue;

  const patch: Partial<Row> = {
    updatedAt: now,
    machineId: existing.machineId || input.machineId,
    sessionId: input.sessionId ?? existing.sessionId,
    agent: input.agent ?? existing.agent,
    cwd: input.cwd ?? existing.cwd,
    title: input.title ?? existing.title,
    kind: input.kind ?? existing.kind,
  };
  if (!keepIssue) {
    Object.assign(patch, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      issueId: input.issueId,
      source: protectedLink ? existing.source : input.source,
      linkedById: input.linkedById ?? existing.linkedById,
      endedAt: null,
    });
    if (!sameIssue) {
      Object.assign(patch, {
        suggestedStateId: null,
        lastNotifiedState: null,
        lastNotifiedAt: null,
        state: input.state ?? "unknown",
        stateAt: now,
      });
    } else if (input.state && input.state !== existing.state) {
      Object.assign(patch, { state: input.state, stateAt: now });
    }
  }
  await db.update(schema.agentSessions).set(patch).where(eq(schema.agentSessions.id, existing.id));
  return { ...existing, ...patch } as Row;
}

export async function unlinkPane(
  db: DbClient,
  machineId: string,
  paneId: string,
  exact = false,
): Promise<Row | null> {
  const row = exact ? await findExact(db, machineId, paneId) : await findRow(db, machineId, paneId);
  if (!row) return null;
  await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, row.id));
  return row;
}

/** Who made a link (its `linked_by_id`), by row id. */
export async function linkerOf(db: DbClient, id: string): Promise<string | null> {
  const [row] = await db
    .select({ linkedById: schema.agentSessions.linkedById })
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .limit(1);
  return row?.linkedById ?? null;
}

/** Remove one link by its row id. */
export async function unlinkById(db: DbClient, id: string): Promise<void> {
  await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, id));
}

/** `endSession` on one row by its id. */
export async function endSessionById(
  db: DbClient,
  id: string,
  sessionId: string | null,
): Promise<Row | null> {
  const [row] = await db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .limit(1);
  return row ? endRow(db, row, sessionId) : null;
}

async function endRow(db: DbClient, row: Row, sessionId: string | null): Promise<Row> {
  if (sessionId && row.sessionId && row.sessionId !== sessionId) return row; // a newer session owns the pane
  const now = Date.now();
  await db
    .update(schema.agentSessions)
    .set({ endedAt: now, updatedAt: now, state: "idle", stateAt: now })
    .where(eq(schema.agentSessions.id, row.id));
  return { ...row, endedAt: now, state: "idle", stateAt: now, updatedAt: now };
}

/** The agent session ended (hook `session_shutdown`): keep the link, mark it inactive. */
export async function endSession(
  db: DbClient,
  machineId: string,
  paneId: string,
  sessionId: string | null,
): Promise<Row | null> {
  const row = await findRow(db, machineId, paneId);
  return row ? endRow(db, row, sessionId) : null;
}

/**
 * Bind a row stored without a machine to the machine that turned out to own
 * the pane: only a row `owner` (the machine's owner) linked.
 */
export async function adoptMachine(
  db: DbClient,
  machineId: string,
  paneId: string,
  owner: string,
): Promise<void> {
  if (!machineId) return;
  const rows = await db
    .select({
      id: schema.agentSessions.id,
      machineId: schema.agentSessions.machineId,
      linkedById: schema.agentSessions.linkedById,
    })
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.paneId, paneId));
  if (rows.some((r) => r.machineId === machineId)) return;
  const blank = rows.find((r) => r.machineId === "" && r.linkedById === owner);
  if (!blank) return;
  await db
    .update(schema.agentSessions)
    .set({ machineId })
    .where(eq(schema.agentSessions.id, blank.id));
}

// ── Settings ──────────────────────────────────────────────────────────────

export const settingsSchema = z.object({
  on_blocked: z.enum(REACTIONS).optional(),
  on_done: z.enum(DONE_REACTIONS).optional(),
});

export interface AgentSessionSettings {
  onBlocked: Reaction;
  onDone: DoneReaction;
}

export async function getSettings(
  db: DbClient,
  workspaceId: string,
): Promise<AgentSessionSettings> {
  const [row] = await db
    .select()
    .from(schema.agentSessionSettings)
    .where(eq(schema.agentSessionSettings.workspaceId, workspaceId))
    .limit(1);
  return {
    onBlocked: (row?.onBlocked as Reaction) ?? "comment",
    onDone: (row?.onDone as DoneReaction) ?? "off",
  };
}

export async function updateSettings(
  db: DbClient,
  workspaceId: string,
  patch: z.infer<typeof settingsSchema>,
): Promise<AgentSessionSettings> {
  const current = await getSettings(db, workspaceId);
  const next = {
    onBlocked: patch.on_blocked ?? current.onBlocked,
    onDone: patch.on_done ?? current.onDone,
  };
  await db
    .insert(schema.agentSessionSettings)
    .values({ workspaceId, ...next, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: schema.agentSessionSettings.workspaceId,
      set: { ...next, updatedAt: Date.now() },
    });
  return next;
}

// ── Agent events ──────────────────────────────────────────────────────────

export interface SessionEvent {
  status: "done" | "blocked";
  paneId: string;
  machineId: string;
  agent?: string | null;
  cwd?: string | null;
  title?: string | null;
  detail?: string | null;
  sessionId?: string | null;
  /**
   * The user who owns the event's machine (relay events). Rows another user
   * linked never react to it; undefined = the legacy env bridge.
   */
  owner?: string;
  /**
   * Set for an agent thread (ATUR-11; `paneId` is then the thread's session
   * id). `turnSeq` is the finished turn's last record (from the bridge);
   * `fetchTurn` reads the turn from the bridge's history before `before`.
   */
  thread?: {
    turnSeq?: number | null;
    fetchTurn: (before: number | null) => Promise<TurnReport | null>;
  };
}

export type EventAction = "none" | "comment" | "suggest" | "auto" | "review";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * An agent finished a turn (done) or needs the human (blocked): record it on
 * the linked session and apply the workspace's reaction on the issue. Returns
 * what was done; a pane without a link is ignored.
 */
export async function recordEvent(
  db: DbClient,
  event: SessionEvent,
): Promise<{ linked: boolean; action: EventAction }> {
  const row = event.thread
    ? await threadRow(db, event.machineId, event.paneId, event.owner)
    : await findRow(db, event.machineId, event.paneId, event.owner);
  if (!row || row.endedAt !== null) return { linked: false, action: "none" };
  const now = Date.now();
  const state: SessionState = event.status;
  const patch: Partial<Row> = {
    state,
    stateAt: now,
    updatedAt: now,
    machineId: row.machineId || event.machineId,
    agent: event.agent ?? row.agent,
    cwd: event.cwd ?? row.cwd,
    title: event.title ?? row.title,
    sessionId: row.sessionId ?? event.sessionId ?? null,
  };

  const settings = await getSettings(db, row.workspaceId);
  const reaction = event.status === "blocked" ? settings.onBlocked : settings.onDone;
  const cooled =
    row.lastNotifiedState === state &&
    row.lastNotifiedAt !== null &&
    now - row.lastNotifiedAt < NOTIFY_COOLDOWN_MS;
  let action: EventAction = "none";

  if (reaction === "review" && event.status === "done") {
    action = await reviewTurn(db, row, event, patch, now);
  } else if (reaction !== "off" && reaction !== "review" && !cooled) {
    const issue = await issuesRepo.findById(db, row.issueId);
    if (issue && !issue.deletedAt) {
      const target = await targetState(db, issue, event.status);
      const label = event.status === "blocked" ? "needs you" : "finished a turn";
      const where = whereText(row.agent, event);
      let html = `<p>Agent ${where} ${label}${event.detail ? `: ${esc(event.detail)}` : "."}</p>`;
      if (reaction === "suggest" && target) {
        html += `<p>Suggested state: <strong>${esc(target.name)}</strong>.</p>`;
        patch.suggestedStateId = target.id;
      }
      if (reaction === "auto" && target) {
        await moveIssue(db, issue, target, row.linkedById);
        html += `<p>Moved to <strong>${esc(target.name)}</strong> automatically.</p>`;
        patch.suggestedStateId = null;
      }
      if (row.linkedById) {
        await commentsRepo.create(db, {
          commentHtml: html,
          access: "internal",
          issueId: issue.id,
          actorId: row.linkedById,
        });
        action =
          reaction === "auto" && target
            ? "auto"
            : reaction === "suggest" && target
              ? "suggest"
              : "comment";
        patch.lastNotifiedState = state;
        patch.lastNotifiedAt = now;
      }
    }
  }
  await db.update(schema.agentSessions).set(patch).where(eq(schema.agentSessions.id, row.id));
  return { linked: true, action };
}

type IssueRow = typeof schema.issues.$inferSelect;

/** "codex (pane 12)" / "codex (thread 12)", escaped. */
function whereText(agent: string | null, event: SessionEvent): string {
  const what = event.thread ? "thread" : "pane";
  return agent ? `${esc(agent)} (${what} ${esc(event.paneId)})` : `${what} ${esc(event.paneId)}`;
}

/**
 * A thread's row: exactly this machine's thread, linked by the machine's
 * owner. Nothing else may see a thread's diff or approvals.
 */
async function threadRow(
  db: DbClient,
  machineId: string,
  session: string,
  owner: string | undefined,
): Promise<Row | null> {
  if (!machineId || !owner) return null;
  const row = await findExact(db, machineId, session);
  return row && row.kind === "thread" && row.linkedById === owner ? row : null;
}

/**
 * Takes the right to post for `key` (a turn, or "done" within the cooldown)
 * in one conditional UPDATE, so two deliveries of one event post once.
 */
async function claimNotify(
  db: DbClient,
  id: string,
  key: string,
  now: number,
  cooldownMs?: number,
): Promise<boolean> {
  const t = schema.agentSessions;
  const differs = or(isNull(t.lastNotifiedState), ne(t.lastNotifiedState, key))!;
  const free =
    cooldownMs === undefined
      ? differs
      : or(differs, isNull(t.lastNotifiedAt), lt(t.lastNotifiedAt, now - cooldownMs))!;
  const claimed = await db
    .update(t)
    .set({ lastNotifiedState: key, lastNotifiedAt: now })
    .where(and(eq(t.id, id), free))
    .returning({ id: t.id });
  return claimed.length > 0;
}

/**
 * The "review" reaction to a finished turn. A completed turn: a comment (for
 * a thread: the turn's summary and diff) and the issue moved to its
 * project's review state when it is in progress. A failed turn: a comment
 * saying so, no move; an interrupted one: nothing. A thread's turn posts once
 * (claimed by its last record); a pane, or a turn the bridge could not
 * report, falls back to the cooldown.
 */
async function reviewTurn(
  db: DbClient,
  row: Row,
  event: SessionEvent,
  patch: Partial<Row>,
  now: number,
): Promise<EventAction> {
  if (!row.linkedById) return "none";
  let report: TurnReport | null = null;
  let claimed = false;
  const fetchTurn = async (before: number | null) => {
    try {
      return (await event.thread?.fetchTurn(before)) ?? null;
    } catch (err) {
      console.error(`thread ${event.paneId} turn fetch failed:`, err);
      return null;
    }
  };
  const turnSeq = event.thread?.turnSeq ?? null;
  if (event.thread && turnSeq !== null) {
    // Claimed before reading: a repeat of this event reads nothing.
    if (!(await claimNotify(db, row.id, `done@${turnSeq}`, now))) return "none";
    claimed = true;
    report = await fetchTurn(turnSeq + 1);
  } else if (event.thread) {
    report = await fetchTurn(null);
    if (report?.lastSeq != null) {
      if (!(await claimNotify(db, row.id, `done@${report.lastSeq}`, now))) return "none";
      claimed = true;
    }
  }
  if (!claimed && !(await claimNotify(db, row.id, "done", now, NOTIFY_COOLDOWN_MS))) {
    return "none";
  }
  if (report?.outcome === "interrupted") return "none";
  const issue = await issuesRepo.findById(db, row.issueId);
  if (!issue || issue.deletedAt) return "none";
  const who = whereText(row.agent ?? event.agent ?? null, event);
  if (report?.outcome === "failed") {
    await commentsRepo.create(db, {
      commentHtml:
        `<p>Agent ${who}: the turn failed${report.reason ? `: ${esc(report.reason)}` : "."}</p>` +
        (report.reply ? `<h4>Last reply</h4><p>${esc(report.reply.slice(0, 2000))}</p>` : ""),
      access: "internal",
      issueId: issue.id,
      actorId: row.linkedById,
    });
    return "comment";
  }
  // A thread whose turn could not be read moves nothing; a pane's "done" is a finished turn.
  const completed = event.thread ? report?.outcome === "completed" : true;
  const target = completed ? await reviewState(db, issue) : null;
  if (target) await moveIssue(db, issue, target, row.linkedById);
  const html = report
    ? turnCommentHtml({ whoHtml: who, report, movedTo: target?.name ?? null })
    : `<p>Agent ${who} finished a turn${event.detail ? `: ${esc(event.detail)}` : "."}</p>` +
      (target ? `<p>Moved to <strong>${esc(target.name)}</strong>.</p>` : "");
  await commentsRepo.create(db, {
    commentHtml: html,
    access: "internal",
    issueId: issue.id,
    actorId: row.linkedById,
  });
  patch.suggestedStateId = null;
  return target ? "review" : "comment";
}

/**
 * The project's review state for a finished turn: "Need(s) Review" by name,
 * else the `need_review` key, else a started state named like review. Null
 * unless the issue is in a started state other than that one (in progress).
 */
export async function reviewState(
  db: DbClient,
  issue: IssueRow,
): Promise<{ id: string; name: string } | null> {
  const states = await db
    .select({
      id: schema.states.id,
      name: schema.states.name,
      key: schema.states.key,
      group: schema.states.groupName,
    })
    .from(schema.states)
    .where(and(eq(schema.states.projectId, issue.projectId), isNull(schema.states.deletedAt)));
  const current = states.find((s) => s.id === issue.stateId);
  // Only work under way moves: not backlog/todo, not closed issues.
  if (current?.group !== "started") return null;
  const target =
    states.find((s) => /^needs?[\s_-]*review$/i.test(s.name.trim())) ??
    states.find((s) => s.key === "need_review") ??
    states.find((s) => s.group === "started" && /review/i.test(s.name));
  if (!target || target.id === issue.stateId) return null;
  return { id: target.id, name: target.name };
}

/** State key to propose for an event, only when the issue is in a state it may leave. */
async function targetState(
  db: DbClient,
  issue: IssueRow,
  status: "done" | "blocked",
): Promise<{ id: string; name: string; key: string } | null> {
  const current = issue.stateId
    ? (
        await db
          .select({ key: schema.states.key, group: schema.states.groupName })
          .from(schema.states)
          .where(eq(schema.states.id, issue.stateId))
          .limit(1)
      )[0]
    : undefined;
  const group = current?.group ?? "";
  if (group === "completed" || group === "cancelled") return null;
  const wantKey = status === "done" ? "need_review" : "needs_you";
  if (current?.key === wantKey) return null;
  // A finished turn only proposes review for work that is under way.
  if (status === "done" && current?.key !== "in_progress") return null;
  const [state] = await db
    .select({ id: schema.states.id, name: schema.states.name, key: schema.states.key })
    .from(schema.states)
    .where(
      and(
        eq(schema.states.projectId, issue.projectId),
        eq(schema.states.key, wantKey),
        isNull(schema.states.deletedAt),
      ),
    )
    .limit(1);
  return state ? { id: state.id, name: state.name, key: state.key ?? wantKey } : null;
}

async function moveIssue(
  db: DbClient,
  issue: IssueRow,
  target: { id: string; name: string },
  actorId: string | null,
): Promise<void> {
  const [old] = issue.stateId
    ? await db
        .select({ name: schema.states.name })
        .from(schema.states)
        .where(eq(schema.states.id, issue.stateId))
        .limit(1)
    : [];
  await issuesRepo.update(db, issue.id, { stateId: target.id });
  await activitiesRepo.create(db, {
    verb: "updated",
    field: "state",
    oldValue: old?.name ?? null,
    newValue: target.name,
    issueId: issue.id,
    actorId,
  });
}

// ── Reads ─────────────────────────────────────────────────────────────────

export interface ListOpts {
  workspaceIds: string[];
  /** Client-facing pane ids; each matches by stored machine + local id. */
  panes?: string[];
  sessionId?: string;
  /** Links to this issue only. */
  issueId?: string;
  state?: SessionState;
  activeOnly?: boolean;
  limit?: number;
}

/** Sessions in the given workspaces, newest activity first, with the linked issue resolved. */
export async function list(db: DbClient, opts: ListOpts): Promise<AgentSessionWire[]> {
  if (opts.workspaceIds.length === 0) return [];
  const conds = [
    inArray(schema.agentSessions.workspaceId, opts.workspaceIds),
    isNull(schema.issues.deletedAt),
  ];
  if (opts.state) conds.push(eq(schema.agentSessions.state, opts.state));
  if (opts.sessionId) conds.push(eq(schema.agentSessions.sessionId, opts.sessionId));
  if (opts.issueId) conds.push(eq(schema.agentSessions.issueId, opts.issueId));
  if (opts.activeOnly) {
    conds.push(isNull(schema.agentSessions.endedAt));
    conds.push(sql`${schema.agentSessions.updatedAt} >= ${Date.now() - ACTIVE_WINDOW_MS}`);
  }
  if (opts.panes) {
    const keys = opts.panes.map((p) => paneKey(p));
    if (keys.length === 0) return [];
    const byPane = keys.map((k) =>
      k.machineId
        ? and(
            eq(schema.agentSessions.paneId, k.paneId),
            or(
              eq(schema.agentSessions.machineId, k.machineId),
              eq(schema.agentSessions.machineId, ""),
            ),
          )
        : eq(schema.agentSessions.paneId, k.paneId),
    );
    conds.push(or(...byPane)!);
  }
  const rows = await db
    .select({
      s: schema.agentSessions,
      issueName: schema.issues.name,
      sequenceId: schema.issues.sequenceId,
      priority: schema.issues.priority,
      identifier: schema.projects.identifier,
      slug: schema.workspaces.slug,
      stateId: schema.states.id,
      stateKey: schema.states.key,
      stateName: schema.states.name,
      stateGroup: schema.states.groupName,
    })
    .from(schema.agentSessions)
    .innerJoin(schema.issues, eq(schema.issues.id, schema.agentSessions.issueId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.issues.projectId))
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.agentSessions.workspaceId))
    .leftJoin(schema.states, eq(schema.states.id, schema.issues.stateId))
    .where(and(...conds))
    .orderBy(desc(schema.agentSessions.updatedAt))
    .limit(Math.min(opts.limit ?? 200, 500));

  return rows.map((r) => {
    const s = r.s;
    return {
      id: s.id,
      paneId: clientPaneId(s.machineId, s.paneId),
      machineId: s.machineId || null,
      localPaneId: s.paneId,
      sessionId: s.sessionId,
      kind: s.kind === "thread" ? "thread" : "pane",
      agent: s.agent,
      state: s.state as SessionState,
      stateAt: s.stateAt,
      source: s.source as LinkSource,
      linkedAt: s.createdAt,
      updatedAt: s.updatedAt,
      endedAt: s.endedAt,
      cwd: s.cwd,
      title: s.title,
      suggestedStateId: s.suggestedStateId,
      issue: {
        id: s.issueId,
        key: `${r.identifier}-${r.sequenceId}`,
        name: r.issueName,
        projectId: s.projectId,
        workspaceSlug: r.slug,
        stateId: r.stateId,
        stateKey: r.stateKey,
        stateName: r.stateName,
        stateGroup: r.stateGroup,
        priority: r.priority,
        url: `${APP_URL}/${r.slug}/projects/${s.projectId}/issues/${r.sequenceId}`,
      },
    };
  });
}

// ── Authz + issue resolution ──────────────────────────────────────────────

export async function requireMemberOf(db: DbClient, slug: string, userId: string) {
  const ws = await workspaceRepo.findBySlug(db, slug);
  if (!ws) throw new HTTPException(404, { message: "Workspace not found" });
  if (ws.ownerId !== userId && !(await memberRepo.isWorkspaceMember(db, ws.id, userId))) {
    throw new HTTPException(403, { message: "Not a member of this workspace" });
  }
  return ws;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^([A-Za-z0-9_]+)-(\d+)$/;

/** An issue of the workspace by uuid, `KEY-12`, or sequence number plus project_id. */
export async function resolveIssueRef(
  db: DbClient,
  workspaceId: string,
  ref: string,
  projectId?: string,
) {
  const base = and(eq(schema.issues.workspaceId, workspaceId), isNull(schema.issues.deletedAt));
  if (UUID.test(ref)) {
    const [row] = await db
      .select()
      .from(schema.issues)
      .where(and(base, eq(schema.issues.id, ref)))
      .limit(1);
    if (row) return row;
  }
  const key = KEY.exec(ref);
  if (key) {
    const [row] = await db
      .select({ issue: schema.issues })
      .from(schema.issues)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.issues.projectId))
      .where(
        and(
          base,
          sql`lower(${schema.projects.identifier}) = ${key[1]!.toLowerCase()}`,
          eq(schema.issues.sequenceId, Number(key[2])),
          isNull(schema.projects.deletedAt),
        ),
      )
      .limit(1);
    if (row) return row.issue;
  }
  if (projectId && /^\d+$/.test(ref)) {
    const [row] = await db
      .select()
      .from(schema.issues)
      .where(
        and(
          base,
          eq(schema.issues.projectId, projectId),
          eq(schema.issues.sequenceId, Number(ref)),
        ),
      )
      .limit(1);
    if (row) return row;
  }
  throw new HTTPException(404, { message: "Issue not found" });
}

export interface IssueForUser {
  issue: IssueRow;
  workspaceId: string;
  slug: string;
  /** `ATUR-11`. */
  key: string;
  url: string;
}

/**
 * An issue the user may work on: by uuid (any workspace they belong to), or
 * by uuid / `KEY-12` within `workspace` (slug). 404 unknown, 403 not a member.
 */
export async function issueForUser(
  db: DbClient,
  userId: string,
  ref: string,
  workspace?: string | null,
): Promise<IssueForUser> {
  let ws: { id: string; slug: string; ownerId: string | null };
  let issue: IssueRow;
  if (workspace) {
    ws = await requireMemberOf(db, workspace, userId);
    issue = await resolveIssueRef(db, ws.id, ref);
  } else {
    const found = UUID.test(ref) ? await issuesRepo.findById(db, ref) : undefined;
    if (!found) throw new HTTPException(404, { message: "Issue not found" });
    const row = await workspaceRepo.findById(db, found.workspaceId);
    if (!row) throw new HTTPException(404, { message: "Issue not found" });
    if (row.ownerId !== userId && !(await memberRepo.isWorkspaceMember(db, row.id, userId))) {
      throw new HTTPException(403, { message: "Not a member of this workspace" });
    }
    ws = row;
    issue = found;
  }
  const [project] = await db
    .select({ identifier: schema.projects.identifier })
    .from(schema.projects)
    .where(eq(schema.projects.id, issue.projectId))
    .limit(1);
  return {
    issue,
    workspaceId: ws.id,
    slug: ws.slug,
    key: `${project?.identifier ?? "ISSUE"}-${issue.sequenceId}`,
    url: `${APP_URL}/${ws.slug}/projects/${issue.projectId}/issues/${issue.sequenceId}`,
  };
}

/**
 * Before re-pointing an existing link to another workspace: the caller must
 * see the workspace the link is in now.
 */
export async function assertCanRelink(
  db: DbClient,
  userId: string,
  machineId: string,
  paneId: string,
  workspaceId: string,
): Promise<void> {
  const existing = await findExact(db, machineId, paneId);
  if (existing && existing.workspaceId !== workspaceId) {
    const visible = await workspaceRepo.listIdsByUser(db, userId);
    if (!visible.includes(existing.workspaceId)) {
      throw new HTTPException(403, { message: "pane is linked in a workspace you cannot access" });
    }
  }
}

export const linkSchema = z.object({
  pane_id: z.string().min(1).max(160),
  machine_id: z.string().max(64).optional(),
  workspace: z.string().min(1),
  issue_id: z.string().min(1),
  project_id: z.string().optional(),
  session_id: z.string().max(128).optional(),
  agent: z.string().max(64).optional(),
  cwd: z.string().max(1024).optional(),
  title: z.string().max(200).optional(),
  source: z.enum(LINK_SOURCES).optional(),
});

/** Validate and apply an explicit link request from a signed-in user (REST / MCP / hook). */
export async function linkForUser(
  db: DbClient,
  userId: string,
  body: z.infer<typeof linkSchema>,
  defaultSource: LinkSource = "manual",
  ownsMachine?: (machineId: string) => Promise<boolean>,
): Promise<AgentSessionWire> {
  const ws = await requireMemberOf(db, body.workspace, userId);
  const issue = await resolveIssueRef(db, ws.id, body.issue_id, body.project_id);
  const key = paneKey(body.pane_id, body.machine_id);
  const owns = ownsMachine ?? (async (id: string) => !!(await machines.findOwned(db, userId, id)));
  if (key.machineId && !(await owns(key.machineId))) {
    throw new HTTPException(403, { message: "not one of your machines" });
  }
  // Re-pointing a pane already linked into another workspace needs membership there too.
  const existing = await findRow(db, key.machineId, key.paneId, userId);
  if (existing && existing.workspaceId !== ws.id) {
    const visible = await workspaceRepo.listIdsByUser(db, userId);
    if (!visible.includes(existing.workspaceId)) {
      throw new HTTPException(403, { message: "pane is linked in a workspace you cannot access" });
    }
  }
  const row = await linkPane(db, {
    ...key,
    workspaceId: ws.id,
    projectId: issue.projectId,
    issueId: issue.id,
    sessionId: body.session_id,
    agent: body.agent,
    cwd: body.cwd,
    title: body.title,
    source: body.source ?? defaultSource,
    state: (body.source ?? defaultSource) === "manual" ? "unknown" : "working",
    linkedById: userId,
  });
  const [wire] = await list(db, { workspaceIds: [row.workspaceId], panes: [body.pane_id] });
  if (!wire) throw new HTTPException(500, { message: "link not readable" });
  return wire;
}

/** Record a bridge agent event (wire shape) on the pane's linked session; never throws. */
export async function recordSessionEvent(
  db: DbClient,
  machineId: string,
  event: AgentEvent,
  owner?: string,
): Promise<void> {
  try {
    await recordEvent(db, {
      status: event.status,
      paneId: event.pane_id,
      machineId,
      owner,
      agent: event.agent,
      cwd: event.cwd,
      title: event.title,
      detail: event.detail,
      sessionId: event.session_id,
    });
  } catch (err) {
    console.error(`agent session event failed (${machineId || "legacy"} ${event.pane_id}):`, err);
  }
}

/**
 * A bridge thread event (ATUR-9 wire shape) on the thread's linked session:
 * only a thread row of this machine linked by its owner; never throws.
 */
export async function recordThreadEvent(
  db: DbClient,
  machineId: string,
  owner: string,
  event: {
    thread_id: string;
    status: "done" | "blocked";
    agent?: string | null;
    title?: string | null;
    approval_title?: string | null;
    question_text?: string | null;
    turn_seq?: number | null;
  },
  get: BridgeGet,
): Promise<void> {
  try {
    await recordEvent(db, {
      status: event.status,
      paneId: event.thread_id,
      machineId,
      owner,
      agent: event.agent,
      title: event.title,
      detail: event.status === "blocked" ? (event.approval_title ?? event.question_text) : null,
      thread: {
        turnSeq: event.status === "done" ? (event.turn_seq ?? null) : null,
        fetchTurn: (before) => fetchTurnReport(get, event.thread_id, before),
      },
    });
  } catch (err) {
    console.error(`agent thread event failed (${machineId} ${event.thread_id}):`, err);
  }
}
