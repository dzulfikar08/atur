// Push fan-out for agent events (an agent pane finished a turn or needs the
// human). Shared by the legacy HTTP path (routes/bridgeEvents.ts, env-configured
// bridge) and the relay path (BridgeRelay Durable Object, per-machine bridges).
import { z } from "zod";
import type { DbClient } from "../db/index";
import type { Env } from "../lib/env";
import { ExpoPushError, sendExpoPush, type ExpoPushMessage } from "../lib/expoPush";
import * as pushTokenRepo from "../repositories/pushTokens";

// Over-long titles/details are clipped, not rejected: a 400 would drop the alert.
const optionalText = (max: number) =>
  z
    .string()
    .max(4096)
    .transform((s) => s.slice(0, max))
    .nullish();

export const agentEventSchema = z.object({
  pane_id: z.string().min(1).max(64),
  status: z.enum(["done", "blocked"]),
  agent: optionalText(64),
  cwd: optionalText(1024),
  title: optionalText(200),
  detail: optionalText(500),
  /** Agent session id (omp: transcript file name after the timestamp), when known. */
  session_id: optionalText(128),
});
export type AgentEvent = z.infer<typeof agentEventSchema>;

/** Push payload for an agent event (contract C); `to` is filled per device. */
export function agentPushMessage(
  event: AgentEvent,
  workspaceSlug: string,
): Omit<ExpoPushMessage, "to"> {
  const folder = event.cwd?.split("/").filter(Boolean).pop();
  const title =
    event.title || (folder ? `${event.agent || "Agent"} in ${folder}` : event.agent) || "Agent";
  const lead =
    event.status === "blocked"
      ? event.detail
        ? `Needs you: ${event.detail}`
        : "Needs you"
      : event.detail
        ? `Done: ${event.detail}`
        : "Finished";
  return {
    title,
    body: `${lead} · ${workspaceSlug}`,
    sound: "default",
    priority: "high",
    channelId: "agents",
    data: { type: "agent", pane_id: event.pane_id, status: event.status },
  };
}

// An agent thread (ATUR-9) finished a turn or waits for an approval or a question. The bridge
// sends its local session id; the relay prefixes it with the machine.
export const threadEventSchema = z.object({
  type: z.literal("thread"),
  thread_id: z.string().min(1).max(64),
  status: z.enum(["done", "blocked"]),
  agent: optionalText(64),
  title: optionalText(200),
  // Kept whole: the phone answers the approval by this id.
  approval_id: z.string().min(1).max(1024).nullish(),
  approval_title: optionalText(300),
  /** Bridge 0.6.0: "blocked" on a question with no approval waiting. Kept whole, like approval_id. */
  question_id: z.string().min(1).max(1024).nullish(),
  question_text: optionalText(300),
  /** For "done": the finished turn's last record (ATUR-11), so the Worker reads that turn. */
  turn_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
});
export type ThreadEvent = z.infer<typeof threadEventSchema>;

/** Category the app registers with "allow" and "deny" actions. */
export const THREAD_APPROVAL_CATEGORY = "thread-approval";

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  zai: "Z.ai",
};

/** Push payload for a thread event; `to` is filled per device. */
export function threadPushMessage(event: ThreadEvent, label: string): Omit<ExpoPushMessage, "to"> {
  const title = event.title || AGENT_NAMES[event.agent ?? ""] || "Agent thread";
  // An approval comes first; with none, a question: its text, and no approve/deny actions.
  const question = event.status === "blocked" && !event.approval_id && !!event.question_id;
  const lead =
    event.status !== "blocked"
      ? "Finished"
      : question
        ? event.question_text || "Has a question for you"
        : event.approval_title
          ? `Approve? ${event.approval_title}`
          : "Needs your approval";
  const blocked = event.status === "blocked" && !!event.approval_id;
  return {
    title,
    body: `${lead} · ${label}`,
    sound: "default",
    priority: "high",
    channelId: "agents",
    ...(blocked ? { categoryId: THREAD_APPROVAL_CATEGORY } : {}),
    data: {
      type: "thread",
      thread_id: event.thread_id,
      status: event.status,
      ...(event.approval_id ? { approval_id: event.approval_id } : {}),
      ...(question ? { question_id: event.question_id } : {}),
    },
  };
}

export type AgentPushResult =
  | { ok: true; sent: number; devices: number; pruned: number }
  | { ok: false; error: string };

/**
 * Push `event` to every device of `userIds`. `label` is the trailing context in
 * the body (workspace slug on the legacy path, machine name on the relay path);
 * `event.pane_id` is whatever id the client opens (prefixed for relay panes).
 * Dead Expo tokens are pruned. Delivery failure is reported, never thrown.
 */
export function pushAgentEvent(
  db: DbClient,
  env: Env,
  userIds: string[],
  event: AgentEvent,
  label: string,
): Promise<AgentPushResult> {
  return pushToUsers(db, env, userIds, agentPushMessage(event, label), {
    status: event.status,
    label,
    id: event.pane_id,
  });
}

/** Push a thread event (`thread_id` already machine-prefixed) to every device of `userIds`. */
export function pushThreadEvent(
  db: DbClient,
  env: Env,
  userIds: string[],
  event: ThreadEvent,
  label: string,
): Promise<AgentPushResult> {
  return pushToUsers(db, env, userIds, threadPushMessage(event, label), {
    status: event.status,
    label,
    id: event.thread_id,
  });
}

async function pushToUsers(
  db: DbClient,
  env: Env,
  userIds: string[],
  base: Omit<ExpoPushMessage, "to">,
  log: { status: string; label: string; id: string },
): Promise<AgentPushResult> {
  const tokens = await pushTokenRepo.tokensForUsers(db, userIds);
  if (tokens.length === 0) return { ok: true, sent: 0, devices: 0, pruned: 0 };

  const { status, label, id } = log;
  let result;
  try {
    result = await sendExpoPush(
      env,
      tokens.map((to) => ({ ...base, to })),
    );
  } catch (err) {
    if (err instanceof ExpoPushError) {
      console.error(`agent-event push failed (${label} ${id}): ${err.message}`);
      return { ok: false, error: err.message };
    }
    throw err;
  }
  if (result.deadTokens.length > 0) await pushTokenRepo.removeTokens(db, result.deadTokens);

  const sent = result.tickets.filter((t) => t.status === "ok").length;
  console.log(
    `agent-event ${status} ${label} ${id}: sent ${sent}/${tokens.length}, pruned ${result.deadTokens.length}`,
  );
  return { ok: true, sent, devices: tokens.length, pruned: result.deadTokens.length };
}
