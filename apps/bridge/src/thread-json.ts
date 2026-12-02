/**
 * Agent threads as the Worker and the phone see them (the ATUR-9 thread
 * contract): Atur Terminal's wire records and thread info turned into plain
 * JSON. Pure, so the mapping is unit-tested against Muxy's own fixtures.
 *
 * Enum numbers come from `muxy-protocol` (activity.rs, agent.rs); a number this
 * bridge does not know maps to a neutral value (`other`, `idle`, `unknown`)
 * instead of failing the whole message.
 */
import {
  WireError,
  arr,
  flag,
  num,
  openNumber,
  optional,
  parseApproval,
  parseLink,
  sessionIdText,
  str,
  u64,
  type ApprovalWire,
  type Cbor,
  type ThreadInfoWire,
  type ThreadLinkWire,
  type ThreadRecordWire,
} from "./muxy-wire";

export type AgentName = "claude" | "codex" | "antigravity" | "zai" | "other";
export type AccessName = "ask" | "edits" | "full";
export type ThreadState = "idle" | "working" | "blocked" | "done";
export type DecisionName = "allow" | "allowSession" | "deny" | "denyStop";
export type ToolName = "command" | "edit" | "read" | "search" | "fetch" | "mcp" | "other";
export type ChangeName = "add" | "update" | "delete";

/** `AgentProvider` numbers of the agents a thread can run. */
export const PROVIDER_BY_AGENT: Record<Exclude<AgentName, "other">, number> = {
  claude: 0,
  codex: 1,
  antigravity: 10,
  zai: 12,
};

/** `AgentAccess` numbers. */
export const ACCESS_NUMBERS: Record<AccessName, number> = { ask: 0, edits: 1, full: 2 };

/** `AgentDecision` numbers. */
export const DECISION_NUMBERS: Record<DecisionName, number> = {
  allow: 0,
  allowSession: 1,
  deny: 2,
  denyStop: 3,
};

const DECISIONS: DecisionName[] = ["allow", "allowSession", "deny", "denyStop"];
const TOOLS: ToolName[] = ["command", "edit", "read", "search", "fetch", "mcp", "other"];
const CHANGES: ChangeName[] = ["add", "update", "delete"];

export function agentName(provider: number): AgentName {
  for (const [name, n] of Object.entries(PROVIDER_BY_AGENT)) {
    if (n === provider) return name as AgentName;
  }
  return "other";
}

/** `AgentState` number → thread state; unknown (0) and newer states read as idle. */
export function threadState(state: number | undefined): ThreadState {
  if (state === 2) return "working";
  if (state === 3) return "blocked";
  if (state === 4) return "done";
  return "idle";
}

export interface ApprovalJson {
  id: string;
  tool: ToolName;
  title: string;
  item?: string;
  canAllowForSession: boolean;
}

export type ThreadEventJson =
  | { kind: "prompt"; text: string }
  | { kind: "ready"; agentSession: string }
  | { kind: "turnStarted" }
  | { kind: "textDelta"; item: string; text: string }
  | { kind: "text"; item: string; text: string }
  | { kind: "reasoningDelta"; item: string; text: string }
  | { kind: "toolStarted"; item: string; tool: ToolName; title: string }
  | { kind: "toolOutput"; item: string; text: string }
  | { kind: "toolFinished"; item: string; ok: boolean; output?: string }
  | {
      kind: "filesChanged";
      item: string;
      changes: { path: string; change: ChangeName; diff?: string }[];
    }
  | { kind: "turnDiff"; diff: string }
  | { kind: "approvalRequested"; approval: ApprovalJson }
  | { kind: "approvalResolved"; id: string; decision: DecisionName | null }
  | { kind: "usage"; inputTokens: number; cachedInputTokens: number; outputTokens: number }
  | { kind: "title"; text: string }
  | { kind: "warning"; text: string }
  | {
      kind: "turnFinished";
      outcome: "completed" | "interrupted" | "failed";
      reason?: string;
    }
  | { kind: "exited"; code: number | null }
  /** The conversation moved to a terminal session, or came back (null). */
  | { kind: "handedOff"; terminal: string | null }
  /** The thread's link changed (null = unlinked). */
  | { kind: "linked"; link: ThreadLinkJson | null }
  /**
   * An image the agent saw or showed. Its WebP bytes come from
   * `GET /threads/:id/images/:hash` (`?thumbnail=1` for at most 480 pixels a side).
   */
  | {
      kind: "image";
      item: string;
      hash: string;
      size: number;
      width: number;
      height: number;
      thumbnailSize: number;
    }
  | { kind: "unknown"; index: number };

/** What a thread works on, such as an Atur issue (`ThreadLink`). */
export type ThreadLinkJson = ThreadLinkWire;

export interface ThreadRecordJson {
  seq: number;
  /** Unix milliseconds. */
  time: number;
  event: ThreadEventJson;
}

export interface ThreadInfoJson {
  agent: AgentName;
  title: string;
  state: ThreadState;
  model: string | null;
  agentSession: string | null;
  pending: ApprovalJson[];
  /** The terminal session the conversation was handed to; the thread takes no prompts meanwhile. */
  terminal: string | null;
  link: ThreadLinkJson | null;
}

export interface ThreadSummaryJson {
  /** The Atur Terminal session id, decimal. */
  id: string;
  /** Project uuid (32 hex digits, as Atur Terminal prints it). */
  project: string;
  projectName: string;
  directory: string;
  agent: AgentName;
  title: string;
  state: ThreadState;
  live: boolean;
}

export interface ThreadProjectJson {
  id: string;
  name: string;
  directory: string;
  /** The project a thread opens in when the start names none. */
  home: boolean;
}

export interface AgentOptionJson {
  agent: AgentName;
  available: boolean;
  reason: string | null;
}

export interface ThreadListJson {
  supported: boolean;
  threads: ThreadSummaryJson[];
  projects: ThreadProjectJson[];
  agents: AgentOptionJson[];
}

export interface ThreadPageJson {
  records: ThreadRecordJson[];
  moreBefore: boolean;
}

export interface ThreadOpenedJson {
  info: ThreadInfoJson;
  records: ThreadRecordJson[];
  moreBefore: boolean;
  restart: number | null;
}

export function approvalJson(a: ApprovalWire): ApprovalJson {
  return {
    id: a.id,
    tool: TOOLS[a.kind] ?? "other",
    title: a.title,
    ...(a.item === null ? {} : { item: a.item }),
    canAllowForSession: a.canAllowForSession,
  };
}

export function infoJson(info: ThreadInfoWire): ThreadInfoJson {
  return {
    agent: agentName(info.provider),
    title: info.title,
    state: threadState(info.state),
    model: info.model,
    agentSession: info.agentSession,
    pending: info.pending.map(approvalJson),
    terminal: info.terminal,
    link: info.link,
  };
}

const text = (v: Cbor | undefined, what: string): string => str(v as Cbor, what);

/** An image's name: the lowercase hex SHA-256 Atur Terminal stores it under. */
export const IMAGE_HASH = /^[0-9a-f]{64}$/;

function optionalString(v: Cbor | undefined, what: string): string | undefined {
  const o = optional(v);
  return o === null ? undefined : str(o, what);
}

function count(v: Cbor | undefined, what: string): number {
  return Number(u64(v as Cbor, what));
}

function outcome(v: Cbor | undefined): Extract<ThreadEventJson, { kind: "turnFinished" }> {
  if (Array.isArray(v)) {
    const index = num(v[0] as Cbor, "turn outcome");
    if (index === 2) {
      const reason = text(arr(v[1] as Cbor, "failed outcome")[0], "failure reason");
      return { kind: "turnFinished", outcome: "failed", reason };
    }
    // A newer outcome with a value: the turn ended, nothing more is known.
    return { kind: "turnFinished", outcome: "completed" };
  }
  const index = num(v as Cbor, "turn outcome");
  return { kind: "turnFinished", outcome: index === 1 ? "interrupted" : "completed" };
}

/** One `ThreadEvent` (an open enum: `[index, struct]`, or a bare number from a newer build). */
export function eventJson(event: Cbor): ThreadEventJson {
  if (typeof event === "number") return { kind: "unknown", index: event };
  const [rawIndex, value] = arr(event, "thread event");
  const index = num(rawIndex as Cbor, "thread event index");
  try {
    const f = arr(value as Cbor, "thread event value");
    switch (index) {
      case 0:
        return { kind: "prompt", text: text(f[0], "prompt") };
      case 1:
        return { kind: "ready", agentSession: text(f[0], "agent session") };
      case 2:
        return { kind: "turnStarted" };
      case 3:
      case 4:
      case 5:
      case 7: {
        const kind = ({ 3: "textDelta", 4: "text", 5: "reasoningDelta", 7: "toolOutput" } as const)[
          index
        ];
        return { kind, item: text(f[0], "item"), text: text(f[1], "text") };
      }
      case 6:
        return {
          kind: "toolStarted",
          item: text(f[0], "item"),
          tool: TOOLS[openNumber(f[1], "tool kind")] ?? "other",
          title: text(f[2], "tool title"),
        };
      case 8: {
        const output = optionalString(f[2], "tool output");
        return {
          kind: "toolFinished",
          item: text(f[0], "item"),
          ok: flag(f[1], "tool ok"),
          ...(output === undefined ? {} : { output }),
        };
      }
      case 9:
        return {
          kind: "filesChanged",
          item: text(f[0], "item"),
          changes: arr(f[1] as Cbor, "file changes").map((c) => {
            const g = arr(c, "file change");
            const diff = optionalString(g[2], "file diff");
            return {
              path: text(g[0], "file path"),
              change: CHANGES[openNumber(g[1], "file change kind")] ?? "update",
              ...(diff === undefined ? {} : { diff }),
            };
          }),
        };
      case 10:
        return { kind: "turnDiff", diff: text(f[0], "turn diff") };
      case 11:
        return { kind: "approvalRequested", approval: approvalJson(parseApproval(f)) };
      case 12: {
        const decision = optional(f[1]);
        return {
          kind: "approvalResolved",
          id: text(f[0], "approval id"),
          decision:
            decision === null ? null : (DECISIONS[openNumber(decision, "decision")] ?? null),
        };
      }
      case 13:
        return {
          kind: "usage",
          inputTokens: count(f[0], "input tokens"),
          cachedInputTokens: count(f[1], "cached input tokens"),
          outputTokens: count(f[2], "output tokens"),
        };
      case 14:
        return { kind: "title", text: text(f[0], "title") };
      case 15:
        return { kind: "warning", text: text(f[0], "warning") };
      case 16:
        return outcome(f[0]);
      case 17: {
        const code = optional(f[0]);
        return { kind: "exited", code: code === null ? null : num(code, "exit code") };
      }
      case 18: {
        const terminal = optional(f[0]);
        return { kind: "handedOff", terminal: terminal === null ? null : sessionIdText(terminal) };
      }
      case 19:
        return { kind: "linked", link: parseLink(f[0]) };
      case 20: {
        const hash = text(f[1], "image hash");
        if (!IMAGE_HASH.test(hash)) throw new WireError("invalid image hash");
        return {
          kind: "image",
          item: text(f[0], "image item"),
          hash,
          size: count(f[2], "image size"),
          width: count(f[3], "image width"),
          height: count(f[4], "image height"),
          thumbnailSize: count(f[5], "thumbnail size"),
        };
      }
      default:
        return { kind: "unknown", index };
    }
  } catch (e) {
    // One unreadable event must not cost the rest of its message.
    if (e instanceof WireError) return { kind: "unknown", index };
    throw e;
  }
}

export function recordJson(record: ThreadRecordWire): ThreadRecordJson {
  return { seq: Number(record.seq), time: Number(record.time), event: eventJson(record.event) };
}

/** A thread's first title, as Atur Terminal makes it: the first non-blank line of the prompt, 80 characters. */
export function titleOf(prompt: string): string {
  const line =
    prompt
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  const chars = [...line];
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : line;
}
