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

/** An image of a prompt or queued prompt (`ImageEvent` without its item). */
export interface ImageJson {
  hash: string;
  size: number;
  width: number;
  height: number;
  thumbnailSize: number;
}

/** How a thread's agent runs (`ThreadSettings`). */
export interface SettingsJson {
  model: string | null;
  effort: string | null;
  fast: boolean;
  access: AccessName;
  plan: boolean;
}

export interface QueueJson {
  /** `id` is a u64 kept as a decimal string. */
  prompts: { id: string; text: string; images: ImageJson[] }[];
  paused: boolean;
}

export interface QuestionJson {
  header: string;
  text: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
  allowText: boolean;
}

export interface QuestionRequestJson {
  id: string;
  item?: string;
  questions: QuestionJson[];
}

export interface BackgroundJson {
  count: number;
  tasks: { id: string; tool: ToolName; title: string }[];
}

export type HeldReasonName = "stopped" | "turns" | "serverDied" | "other";
export interface HeldJson {
  reason: HeldReasonName;
  waiting: number;
}

export type PullRequestSourceName = "linked" | "created" | "branch" | "other";
export interface PullRequestJson {
  /** `host/owner/name`, such as `github.com/acme/atur`. */
  repository: string;
  number: number;
  url: string;
  source: PullRequestSourceName;
  watch: boolean;
}

export type PromptOriginName = "task" | "message" | "report" | "pullRequest" | "other";
export interface PromptFromJson {
  origin: PromptOriginName;
  threads: { id: string; title: string }[];
}

export type ThreadEventJson =
  | {
      kind: "prompt";
      text: string;
      images?: ImageJson[];
      /** Sent into a running turn. */
      steer?: true;
      /** Another thread (or a pull request) sent it; absent when the user did. */
      from?: PromptFromJson;
    }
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
  | { kind: "configured"; settings: SettingsJson }
  | { kind: "queue"; queue: QueueJson }
  | { kind: "questionRequested"; question: QuestionRequestJson }
  | { kind: "questionResolved"; id: string; answered: boolean }
  /** A plan in Markdown, proposed in plan mode; nothing was carried out. */
  | { kind: "planProposed"; item: string; text: string }
  | { kind: "compacted"; automatic: boolean; tokensBefore: number }
  /** `resetsAt` in Unix seconds, 0 = unknown. */
  | { kind: "usageLimit"; reached: boolean; usedPercent: number; resetsAt: number }
  /** What can be done with the prompt record `prompt`; the latest one wins. */
  | { kind: "checkpoint"; prompt: number; files: boolean; rewind: boolean; fork: boolean }
  /** Records from seq `to` up to this one are no longer part of the conversation. */
  | { kind: "rewound"; to: number; files: boolean }
  | { kind: "background"; background: BackgroundJson }
  /** `thread.id` is the bare session id on the same machine. */
  | { kind: "delegated"; thread: { id: string; title: string } }
  | { kind: "held"; held: HeldJson | null }
  | { kind: "pullRequests"; pullRequests: PullRequestJson[] }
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
  /** Null from a server before 2.3.0. */
  settings: SettingsJson | null;
  queue: QueueJson;
  pendingQuestions: QuestionRequestJson[];
  background: BackgroundJson;
  held: HeldJson | null;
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
  /** Tasks its agent runs in the background (servers from 2.3.0). */
  background?: number;
  /** The thread that delegated to it (bare session id here; the Worker prefixes it). */
  parent?: string | null;
  /** Its latest linked pull request as last read. */
  pullRequest?: PullRequestBadgeJson | null;
}

export type PullRequestStateName = "open" | "draft" | "merged" | "closed" | "unknown";
export type CheckStateName = "pending" | "passed" | "failed" | "skipped";
export interface PullRequestBadgeJson {
  number: number;
  state: PullRequestStateName;
  checks: CheckStateName | null;
}

export interface ModelJson {
  id: string;
  name: string;
  /** The agent's default model (listed first). */
  default?: true;
  /** Reasoning efforts it takes, lowest first. */
  efforts: string[];
  defaultEffort: string | null;
  /** It has a fast mode. */
  fast: boolean;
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
  /** Present when the server lists the agent's models. */
  models?: ModelJson[];
  /** Its threads can run in plan mode. */
  plan?: boolean;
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

/** A field of the thread info read leniently: one broken field never costs the thread. */
function lenient<T>(v: Cbor | undefined, read: (v: Cbor) => T, fallback: T): T {
  if (v === undefined || v === null) return fallback;
  try {
    return read(v);
  } catch (e) {
    if (e instanceof WireError) return fallback;
    throw e;
  }
}

const EMPTY_QUEUE: QueueJson = { prompts: [], paused: false };
const NO_BACKGROUND: BackgroundJson = { count: 0, tasks: [] };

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
    settings: lenient(info.settings, settingsJson, null),
    queue: lenient(info.queue, queueJson, EMPTY_QUEUE),
    pendingQuestions: lenient(
      info.pendingQuestions,
      (v) => arr(v, "pending questions").map(questionRequestJson),
      [],
    ),
    background: lenient(info.background, backgroundJson, NO_BACKGROUND),
    held: lenient(info.held, heldJson, null),
  };
}

const ACCESS_NAMES: AccessName[] = ["ask", "edits", "full"];
const HELD_REASONS: HeldReasonName[] = ["stopped", "turns", "serverDied"];
const PR_SOURCES: PullRequestSourceName[] = ["linked", "created", "branch"];
const PR_STATES: PullRequestStateName[] = ["open", "draft", "merged", "closed"];
const CHECK_STATES: CheckStateName[] = ["pending", "passed", "failed", "skipped"];
const ORIGINS: PromptOriginName[] = ["task", "message", "report", "pullRequest"];

export function pullRequestBadgeJson(b: {
  number: number;
  state: number;
  checks: number | null;
}): PullRequestBadgeJson {
  return {
    number: b.number,
    state: PR_STATES[b.state] ?? "unknown",
    checks: b.checks === null ? null : (CHECK_STATES[b.checks] ?? null),
  };
}

export function modelJson(
  m: { id: string; label: string; efforts: string[]; defaultEffort: string | null; fast: boolean },
  first: boolean,
): ModelJson {
  return {
    id: m.id,
    name: m.label,
    ...(first ? { default: true as const } : {}),
    efforts: m.efforts,
    defaultEffort: m.defaultEffort,
    fast: m.fast,
  };
}

/** `ThreadSettings` = `[model, effort, fast, access, plan?]`. */
export function settingsJson(v: Cbor): SettingsJson {
  const f = arr(v, "thread settings");
  return {
    model: optionalString(f[0], "model") ?? null,
    effort: optionalString(f[1], "effort") ?? null,
    fast: flag(f[2], "fast"),
    // A newer access this bridge can't name reads as the safest one.
    access: ACCESS_NAMES[openNumber(f[3], "access")] ?? "ask",
    plan: f[4] === true,
  };
}

/** `ImageEvent` = `[item, hash, size, width, height, thumbnail_size]`; null for a bad hash. */
function imageJson(v: Cbor): ImageJson | null {
  const f = arr(v, "image");
  const hash = text(f[1], "image hash");
  if (!IMAGE_HASH.test(hash)) return null;
  return {
    hash,
    size: count(f[2], "image size"),
    width: count(f[3], "image width"),
    height: count(f[4], "image height"),
    thumbnailSize: count(f[5], "thumbnail size"),
  };
}

function imagesJson(v: Cbor | undefined): ImageJson[] {
  if (v === undefined) return [];
  return arr(v, "images")
    .map(imageJson)
    .filter((i): i is ImageJson => i !== null);
}

/** `QueueEvent` = `[prompts, paused]`, `QueuedPrompt` = `[id, text, images]`. */
export function queueJson(v: Cbor): QueueJson {
  const f = arr(v, "queue");
  return {
    prompts: (f[0] === undefined ? [] : arr(f[0], "queued prompts")).map((p) => {
      const g = arr(p, "queued prompt");
      return {
        id: String(u64(g[0] as Cbor, "queued prompt id")),
        text: text(g[1], "queued prompt text"),
        images: imagesJson(g[2]),
      };
    }),
    paused: f[1] === true,
  };
}

/** `QuestionRequest` = `[id, item?, questions]`, `Question` = `[header, text, options, multi_select, allow_text]`. */
export function questionRequestJson(v: Cbor): QuestionRequestJson {
  const f = arr(v, "question request");
  const item = optionalString(f[1], "question item");
  return {
    id: text(f[0], "question id"),
    ...(item === undefined ? {} : { item }),
    questions: arr(f[2] as Cbor, "questions").map((q) => {
      const g = arr(q, "question");
      return {
        header: text(g[0], "question header"),
        text: text(g[1], "question text"),
        options: (g[2] === undefined ? [] : arr(g[2], "question options")).map((o) => {
          const h = arr(o, "question option");
          return {
            label: text(h[0], "option label"),
            description: text(h[1], "option description"),
          };
        }),
        multiSelect: g[3] === true,
        allowText: g[4] === true,
      };
    }),
  };
}

/** `BackgroundEvent` = `[count, tasks]`, `BackgroundTask` = `[id, kind, title]`. */
export function backgroundJson(v: Cbor): BackgroundJson {
  const f = arr(v, "background");
  return {
    count: f[0] === undefined ? 0 : count(f[0], "background count"),
    tasks: (f[1] === undefined ? [] : arr(f[1], "background tasks")).map((t) => {
      const g = arr(t, "background task");
      return {
        id: text(g[0], "task id"),
        tool: TOOLS[openNumber(g[1], "task kind")] ?? "other",
        title: text(g[2], "task title"),
      };
    }),
  };
}

/** `Held` = `[reason, waiting]`. */
export function heldJson(v: Cbor): HeldJson {
  const f = arr(v, "held");
  return {
    reason: HELD_REASONS[openNumber(f[0], "held reason")] ?? "other",
    waiting: f[1] === undefined ? 0 : count(f[1], "held waiting"),
  };
}

/** `LinkedPullRequest` = `[[repository, number], source, watch]`. */
function pullRequestJson(v: Cbor): PullRequestJson {
  const f = arr(v, "linked pull request");
  const ref = arr(f[0] as Cbor, "pull request ref");
  const repository = text(ref[0], "pull request repository");
  const number = count(ref[1], "pull request number");
  return {
    repository,
    number,
    url: `https://${repository}/pull/${number}`,
    source: PR_SOURCES[openNumber(f[1], "pull request source")] ?? "other",
    watch: f[2] === true,
  };
}

/** `PromptFrom` = `[origin, threads]`, `PromptSource` = `[session, title, report]`. */
function promptFromJson(v: Cbor): PromptFromJson {
  const f = arr(v, "prompt from");
  return {
    origin: ORIGINS[openNumber(f[0], "prompt origin")] ?? "other",
    threads: (f[1] === undefined ? [] : arr(f[1], "prompt sources")).map((t) => {
      const g = arr(t, "prompt source");
      return { id: sessionIdText(g[0] as Cbor), title: text(g[1], "prompt source title") };
    }),
  };
}

function promptJson(f: Cbor[]): Extract<ThreadEventJson, { kind: "prompt" }> {
  const images = imagesJson(f[1]);
  const from = optional(f[3]);
  return {
    kind: "prompt",
    text: text(f[0], "prompt"),
    ...(images.length > 0 ? { images } : {}),
    ...(f[2] === true ? { steer: true as const } : {}),
    ...(from === null ? {} : { from: promptFromJson(from) }),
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
        return promptJson(f);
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
      case 21:
        return { kind: "configured", settings: settingsJson(f) };
      case 22:
        return { kind: "queue", queue: queueJson(f) };
      // 23 (the agent's commands) is not needed on the phone: unknown.
      case 24:
        return { kind: "questionRequested", question: questionRequestJson(f) };
      case 25:
        return {
          kind: "questionResolved",
          id: text(f[0], "question id"),
          answered: flag(f[1], "question answered"),
        };
      case 26:
        return { kind: "planProposed", item: text(f[0], "item"), text: text(f[1], "plan") };
      case 27:
        return {
          kind: "compacted",
          automatic: f[0] === true,
          tokensBefore: f[1] === undefined ? 0 : count(f[1], "tokens before"),
        };
      case 28:
        return {
          kind: "usageLimit",
          reached: f[0] === true,
          usedPercent: f[1] === undefined ? 0 : count(f[1], "used percent"),
          resetsAt: f[2] === undefined ? 0 : count(f[2], "resets at"),
        };
      case 29:
        return {
          kind: "checkpoint",
          prompt: count(f[0], "checkpoint prompt"),
          files: f[1] === true,
          rewind: f[2] === true,
          fork: f[3] === true,
        };
      case 30:
        return { kind: "rewound", to: count(f[0], "rewound to"), files: f[1] === true };
      case 31:
        return { kind: "background", background: backgroundJson(f) };
      case 32:
        return {
          kind: "delegated",
          thread: { id: sessionIdText(f[0] as Cbor), title: text(f[1], "delegated title") },
        };
      case 33: {
        const held = optional(f[0]);
        return { kind: "held", held: held === null ? null : heldJson(held) };
      }
      case 34:
        return {
          kind: "pullRequests",
          pullRequests: (f[0] === undefined ? [] : arr(f[0], "pull requests")).map(pullRequestJson),
        };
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
