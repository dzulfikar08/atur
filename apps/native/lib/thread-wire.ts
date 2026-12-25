// Wire shapes of agent threads (ATUR-9), kept free of React Native so bun can
// test them. The contract is shared with apps/bridge and the Worker
// (apps/app/src/worker/routes): records and stream frames are camelCase, but
// the Worker's snake_case middleware rewrites the keys of its HTTP JSON
// replies, so every incoming object goes through `camelKeys` first and both
// spellings parse to the same thing.

export type ThreadAgent = "claude" | "codex" | "antigravity" | "zai" | "other";
export type ThreadAccess = "ask" | "edits" | "full";
export type ThreadState = "idle" | "working" | "blocked" | "done";
export type ThreadToolKind = "command" | "edit" | "read" | "search" | "fetch" | "mcp" | "other";
export type ThreadDecision = "allow" | "allowSession" | "deny" | "denyStop";
export type FileChangeKind = "add" | "update" | "delete";
export type TurnOutcome = "completed" | "interrupted" | "failed";

export interface ThreadApproval {
  id: string;
  tool: ThreadToolKind;
  title: string;
  /** The tool item the approval is about, when the agent says. */
  item?: string;
  canAllowForSession: boolean;
}

export interface ThreadFileChange {
  path: string;
  change: FileChangeKind;
  diff?: string;
}

export interface ThreadUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** An image sent with a prompt or queued with one; `hash` names it on the thread's image route. */
export interface ThreadImageRef {
  hash: string;
  size: number;
  width: number;
  height: number;
  thumbnailSize: number;
}

/** Where a prompt came from when the user didn't type it (another thread, a pull request). */
export type PromptOrigin = "task" | "message" | "report" | "pullRequest" | "other";

export interface ThreadRef {
  /** Bare session id as the wire has it; the phone adds the machine prefix. */
  id: string;
  title: string;
}

export interface PromptFrom {
  origin: PromptOrigin;
  threads: ThreadRef[];
}

/** How the thread's agent runs: model, effort, access and plan mode. */
export interface ThreadSettings {
  model: string | null;
  effort: string | null;
  fast: boolean;
  access: ThreadAccess;
  plan: boolean;
}

export interface QueuedPrompt {
  /** u64 on the wire: a string. */
  id: string;
  text: string;
  images: ThreadImageRef[];
}

/** Prompts waiting for the running turn to end. */
export interface ThreadQueue {
  prompts: QueuedPrompt[];
  paused: boolean;
}

export interface QuestionOption {
  label: string;
  description: string;
}

export interface ThreadQuestion {
  header: string;
  text: string;
  options: QuestionOption[];
  multiSelect: boolean;
  allowText: boolean;
}

/** The agent asks the user one or more questions and waits for the answers. */
export interface ThreadQuestionRequest {
  id: string;
  item?: string;
  questions: ThreadQuestion[];
}

/** One answer per question, in order. */
export interface QuestionAnswer {
  selected: string[];
  text?: string;
}

export interface BackgroundTask {
  id: string;
  tool: ThreadToolKind;
  title: string;
}

/** What the agent runs in the background; a thread with any is not finished. */
export interface ThreadBackground {
  count: number;
  tasks: BackgroundTask[];
}

export type HeldReason = "stopped" | "turns" | "serverDied" | "other";

/** What other threads sent waits for the user ("Go on" lets it in). */
export interface ThreadHeld {
  reason: HeldReason;
  waiting: number;
}

export interface ThreadPullRequest {
  number: number;
  /** https:// */
  url: string;
  watch: boolean;
  /** `host/owner/name`, such as `github.com/acme/atur`; "" when absent. */
  repository: string;
}

/** What a prompt's checkpoint allows: going back to before it, with its files. */
export interface ThreadCheckpoint {
  prompt: number;
  files: boolean;
  rewind: boolean;
  fork: boolean;
}

export const EMPTY_QUEUE: ThreadQueue = { prompts: [], paused: false };
export const NO_BACKGROUND: ThreadBackground = { count: 0, tasks: [] };

export type ThreadEvent =
  | {
      kind: "prompt";
      text: string;
      images?: ThreadImageRef[];
      /** Sent into a running turn. */
      steer?: true;
      /** Not typed by the user: another thread or a pull request sent it. */
      from?: PromptFrom;
    }
  | { kind: "ready"; agentSession: string | null }
  | { kind: "turnStarted" }
  | { kind: "textDelta"; item: string; text: string }
  | { kind: "text"; item: string; text: string }
  | { kind: "reasoningDelta"; item: string; text: string }
  | { kind: "toolStarted"; item: string; tool: ThreadToolKind; title: string }
  | { kind: "toolOutput"; item: string; text: string }
  | { kind: "toolFinished"; item: string; ok: boolean; output?: string }
  | { kind: "filesChanged"; item: string; changes: ThreadFileChange[] }
  | { kind: "turnDiff"; diff: string }
  | { kind: "approvalRequested"; approval: ThreadApproval }
  | { kind: "approvalResolved"; id: string; decision: ThreadDecision | null }
  | ({ kind: "usage" } & ThreadUsage)
  | { kind: "title"; text: string }
  | { kind: "warning"; text: string }
  | { kind: "turnFinished"; outcome: TurnOutcome; reason?: string }
  | { kind: "exited"; code: number | null }
  /** The conversation moved to a terminal session (ATUR-10), or came back (null). */
  | { kind: "handedOff"; terminal: string | null }
  /** The thread's issue link changed (ATUR-11); null = unlinked. */
  | { kind: "linked"; link: ThreadLink | null }
  /** An image the agent saw or showed (ATUR-13); its WebP comes from the thread's image route. */
  | { kind: "image"; item: string; hash: string; width: number; height: number }
  | { kind: "configured"; settings: ThreadSettings }
  | { kind: "queue"; queue: ThreadQueue }
  | { kind: "questionRequested"; question: ThreadQuestionRequest }
  | { kind: "questionResolved"; id: string; answered: boolean }
  | { kind: "planProposed"; item: string; text: string }
  | { kind: "compacted"; automatic: boolean; tokensBefore: number }
  /** `resetsAt` Unix seconds, 0 = unknown. */
  | { kind: "usageLimit"; reached: boolean; usedPercent: number; resetsAt: number }
  | ({ kind: "checkpoint" } & ThreadCheckpoint)
  /** Hides every record from the prompt with seq `to` up to (not including) this one. */
  | { kind: "rewound"; to: number; files: boolean }
  | { kind: "background"; background: ThreadBackground }
  | { kind: "delegated"; thread: ThreadRef }
  | { kind: "held"; held: ThreadHeld | null }
  | { kind: "pullRequests"; pullRequests: ThreadPullRequest[] }
  | { kind: "unknown"; index?: number };

/** An image's name: the lowercase hex SHA-256 Atur Terminal stores it under. */
export const IMAGE_HASH = /^[0-9a-f]{64}$/;

/** What a thread works on: an Atur issue (label = its key, `ATUR-11`). */
export interface ThreadLink {
  label: string;
  title: string;
  /** https:// */
  url: string;
}

export interface ThreadRecord {
  seq: number;
  /** Unix ms. */
  time: number;
  event: ThreadEvent;
}

export interface ThreadSummary {
  /** Machine-prefixed like pane ids: "<machine>~<session>". */
  id: string;
  /** Atur Terminal project uuid. */
  project: string;
  projectName: string;
  directory: string;
  agent: ThreadAgent;
  title: string;
  state: ThreadState;
  live: boolean;
  /** Tasks the agent runs in the background (0 when the bridge doesn't say). */
  background: number;
  /** The thread that started this one (machine-prefixed), if any. */
  parent: string | null;
  pullRequest: ThreadSummaryPullRequest | null;
}

export interface ThreadSummaryPullRequest {
  number: number;
  /** "open" | "draft" | "merged" | "closed" | "unknown". */
  state: string;
  /** "pending" | "passed" | "failed" | "skipped"; null without checks. */
  checks: string | null;
}

export interface ThreadInfo {
  agent: ThreadAgent;
  title: string;
  state: ThreadState;
  model: string | null;
  agentSession: string | null;
  pending: ThreadApproval[];
  /** The terminal session the conversation was handed to; the thread takes no prompts meanwhile. */
  terminal: string | null;
  link: ThreadLink | null;
  /** null from an older bridge. */
  settings: ThreadSettings | null;
  queue: ThreadQueue;
  pendingQuestions: ThreadQuestionRequest[];
  background: ThreadBackground;
  held: ThreadHeld | null;
}

export interface ThreadProject {
  id: string;
  name: string;
  directory: string;
  /** The server's Home project, where a start without a project goes. */
  home: boolean;
}

export interface ThreadModel {
  id: string;
  name: string;
  default: boolean;
}

export interface ThreadAgentAvailability {
  agent: ThreadAgent;
  available: boolean;
  reason: string | null;
  /** The models the agent offers; empty when the Terminal doesn't list them. */
  models: ThreadModel[];
}

export interface ThreadMachine {
  machine: string;
  name: string;
  supported: boolean;
  projects: ThreadProject[];
  agents: ThreadAgentAvailability[];
}

export interface ThreadList {
  threads: ThreadSummary[];
  machines: ThreadMachine[];
}

export interface ThreadHistory {
  records: ThreadRecord[];
  moreBefore: boolean;
}

export interface NewThread {
  machine: string;
  project?: string;
  agent: ThreadAgent;
  model?: string;
  access: ThreadAccess;
  /** The first prompt; with `issue`, an optional note added to the issue's prompt. */
  prompt: string;
  /** Atur issue uuid (ATUR-11): the Worker builds the prompt from it and links the thread. */
  issue?: string;
  /** The issue's updated_at as shown; the Worker refuses (409) an issue edited since. */
  issue_updated_at?: string;
}

/** Stream frames, bridge → phone (relayed verbatim by the Worker). */
export type ThreadFrame =
  | {
      type: "opened";
      info: ThreadInfo;
      records: ThreadRecord[];
      moreBefore: boolean;
      restart: number | null;
    }
  | { type: "records"; records: ThreadRecord[] }
  | { type: "closed"; reason: string }
  | { type: "error"; message: string }
  | { type: "pong" };

// --- keys ----------------------------------------------------------------------

function camel(key: string): string {
  return key.includes("_") ? key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()) : key;
}

/** Deep copy with snake_case keys turned camelCase (`more_before` → `moreBefore`). */
export function camelKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[camel(key)] = camelKeys(inner);
    }
    return out;
  }
  return value;
}

// --- coercion ------------------------------------------------------------------

type Obj = Record<string, unknown>;

const obj = (value: unknown): Obj | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : null;
const str = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;
const num = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
  typeof value === "string" && (options as readonly string[]).includes(value)
    ? (value as T)
    : fallback;

const AGENTS = ["claude", "codex", "antigravity", "zai", "other"] as const;
const STATES = ["idle", "working", "blocked", "done"] as const;
const TOOLS = ["command", "edit", "read", "search", "fetch", "mcp", "other"] as const;
const DECISIONS = ["allow", "allowSession", "deny", "denyStop"] as const;
const CHANGES = ["add", "update", "delete"] as const;
const OUTCOMES = ["completed", "interrupted", "failed"] as const;
const ACCESS = ["ask", "edits", "full"] as const;
const ORIGINS = ["task", "message", "report", "pullRequest", "other"] as const;
const HELD_REASONS = ["stopped", "turns", "serverDied", "other"] as const;

/** u64 ids may arrive as strings or (small) numbers; both become strings. */
const idOf = (value: unknown): string | null =>
  typeof value === "string" && value !== ""
    ? value
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : null;

const list = <T>(value: unknown, parse: (item: unknown) => T | null): T[] =>
  Array.isArray(value) ? value.map(parse).filter((item): item is T => item !== null) : [];

export function parseImageRef(value: unknown): ThreadImageRef | null {
  const i = obj(value);
  if (!i || typeof i.hash !== "string" || !IMAGE_HASH.test(i.hash)) return null;
  const width = num(i.width);
  const height = num(i.height);
  if (width <= 0 || height <= 0) return null;
  return {
    hash: i.hash,
    size: num(i.size),
    width,
    height,
    thumbnailSize: num(i.thumbnailSize),
  };
}

function parseThreadRef(value: unknown): ThreadRef | null {
  const t = obj(value);
  const id = idOf(t?.id);
  if (!t || id === null) return null;
  return { id, title: str(t.title) };
}

function parseFrom(value: unknown): PromptFrom | undefined {
  const f = obj(value);
  if (!f) return undefined;
  return { origin: oneOf(f.origin, ORIGINS, "other"), threads: list(f.threads, parseThreadRef) };
}

export function parseSettings(value: unknown): ThreadSettings | null {
  const s = obj(value);
  if (!s) return null;
  return {
    model: typeof s.model === "string" && s.model !== "" ? s.model : null,
    effort: typeof s.effort === "string" && s.effort !== "" ? s.effort : null,
    fast: s.fast === true,
    access: oneOf(s.access, ACCESS, "ask"),
    plan: s.plan === true,
  };
}

function parseQueuedPrompt(value: unknown): QueuedPrompt | null {
  const p = obj(value);
  const id = idOf(p?.id);
  if (!p || id === null) return null;
  return { id, text: str(p.text), images: list(p.images, parseImageRef) };
}

/** A queue; absent or malformed = empty and running. */
export function parseQueue(value: unknown): ThreadQueue {
  const q = obj(value);
  if (!q) return EMPTY_QUEUE;
  return { prompts: list(q.prompts, parseQueuedPrompt), paused: q.paused === true };
}

function parseOption(value: unknown): QuestionOption | null {
  const o = obj(value);
  if (!o || typeof o.label !== "string") return null;
  return { label: o.label, description: str(o.description) };
}

function parseQuestion(value: unknown): ThreadQuestion | null {
  const q = obj(value);
  if (!q) return null;
  return {
    header: str(q.header),
    text: str(q.text),
    options: list(q.options, parseOption),
    multiSelect: q.multiSelect === true,
    allowText: q.allowText === true,
  };
}

export function parseQuestionRequest(value: unknown): ThreadQuestionRequest | null {
  const r = obj(value);
  const id = idOf(r?.id);
  if (!r || id === null) return null;
  const questions = list(r.questions, parseQuestion);
  if (questions.length === 0) return null;
  return {
    id,
    ...(typeof r.item === "string" && r.item !== "" ? { item: r.item } : {}),
    questions,
  };
}

function parseTask(value: unknown): BackgroundTask | null {
  const t = obj(value);
  const id = idOf(t?.id);
  if (!t || id === null) return null;
  return { id, tool: oneOf(t.tool ?? t.kind, TOOLS, "other"), title: str(t.title) };
}

export function parseBackground(value: unknown): ThreadBackground {
  const b = obj(value);
  if (!b) return NO_BACKGROUND;
  const tasks = list(b.tasks, parseTask);
  return { count: Math.max(num(b.count), tasks.length), tasks };
}

export function parseHeld(value: unknown): ThreadHeld | null {
  const h = obj(value);
  if (!h) return null;
  return { reason: oneOf(h.reason, HELD_REASONS, "other"), waiting: num(h.waiting) };
}

function parsePullRequest(value: unknown): ThreadPullRequest | null {
  const p = obj(value);
  if (!p || typeof p.number !== "number" || !Number.isFinite(p.number)) return null;
  if (typeof p.url !== "string" || !p.url.startsWith("https://")) return null;
  return { number: p.number, url: p.url, watch: p.watch === true, repository: str(p.repository) };
}

function parseSummaryPullRequest(value: unknown): ThreadSummaryPullRequest | null {
  const p = obj(value);
  if (!p || typeof p.number !== "number" || !Number.isFinite(p.number)) return null;
  return {
    number: p.number,
    state: str(p.state, "unknown"),
    checks: typeof p.checks === "string" && p.checks !== "" ? p.checks : null,
  };
}

function parseModel(value: unknown): ThreadModel | null {
  const m = obj(value);
  if (!m || typeof m.id !== "string" || m.id === "") return null;
  return { id: m.id, name: str(m.name) || m.id, default: m.default === true };
}

export function parseApproval(value: unknown): ThreadApproval | null {
  const a = obj(value);
  if (!a || typeof a.id !== "string" || a.id === "") return null;
  return {
    id: a.id,
    tool: oneOf(a.tool, TOOLS, "other"),
    title: str(a.title),
    ...(typeof a.item === "string" ? { item: a.item } : {}),
    canAllowForSession: a.canAllowForSession === true,
  };
}

function parseApprovals(value: unknown): ThreadApproval[] {
  if (!Array.isArray(value)) return [];
  return value.map(parseApproval).filter((a): a is ThreadApproval => a !== null);
}

function parseChange(value: unknown): ThreadFileChange | null {
  const c = obj(value);
  if (!c || typeof c.path !== "string") return null;
  return {
    path: c.path,
    change: oneOf(c.change, CHANGES, "update"),
    ...(typeof c.diff === "string" ? { diff: c.diff } : {}),
  };
}

/** One event; kinds this build does not know (or malformed ones) become `unknown`. */
export function parseEvent(value: unknown): ThreadEvent {
  const e = obj(value);
  if (!e) return { kind: "unknown" };
  const item = str(e.item);
  const text = str(e.text);
  switch (e.kind) {
    case "prompt": {
      const images = list(e.images, parseImageRef);
      const from = parseFrom(e.from);
      return {
        kind: "prompt",
        text,
        ...(images.length > 0 ? { images } : {}),
        ...(e.steer === true ? { steer: true as const } : {}),
        ...(from ? { from } : {}),
      };
    }
    case "title":
    case "warning":
      return { kind: e.kind, text };
    case "ready":
      return {
        kind: "ready",
        agentSession: typeof e.agentSession === "string" ? e.agentSession : null,
      };
    case "turnStarted":
      return { kind: "turnStarted" };
    case "textDelta":
    case "text":
    case "reasoningDelta":
    case "toolOutput":
      return { kind: e.kind, item, text };
    case "toolStarted":
      return {
        kind: "toolStarted",
        item,
        tool: oneOf(e.tool, TOOLS, "other"),
        title: str(e.title),
      };
    case "toolFinished":
      return {
        kind: "toolFinished",
        item,
        ok: e.ok === true,
        ...(typeof e.output === "string" ? { output: e.output } : {}),
      };
    case "filesChanged":
      return {
        kind: "filesChanged",
        item,
        changes: Array.isArray(e.changes)
          ? e.changes.map(parseChange).filter((c): c is ThreadFileChange => c !== null)
          : [],
      };
    case "turnDiff":
      return { kind: "turnDiff", diff: str(e.diff) };
    case "approvalRequested": {
      const approval = parseApproval(e.approval);
      return approval ? { kind: "approvalRequested", approval } : { kind: "unknown" };
    }
    case "approvalResolved":
      if (typeof e.id !== "string") return { kind: "unknown" };
      return {
        kind: "approvalResolved",
        id: e.id,
        decision: e.decision == null ? null : oneOf(e.decision, DECISIONS, "deny"),
      };
    case "usage":
      return {
        kind: "usage",
        inputTokens: num(e.inputTokens),
        cachedInputTokens: num(e.cachedInputTokens),
        outputTokens: num(e.outputTokens),
      };
    case "turnFinished":
      return {
        kind: "turnFinished",
        outcome: oneOf(e.outcome, OUTCOMES, "completed"),
        ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
      };
    case "exited":
      return { kind: "exited", code: typeof e.code === "number" ? e.code : null };
    case "handedOff":
      return {
        kind: "handedOff",
        terminal: typeof e.terminal === "string" && e.terminal !== "" ? e.terminal : null,
      };
    case "linked":
      return { kind: "linked", link: parseLink(e.link) };
    case "image": {
      const hash = str(e.hash);
      const side = (v: unknown) =>
        typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 16_383 ? v : null;
      const width = side(e.width);
      const height = side(e.height);
      if (!IMAGE_HASH.test(hash) || width === null || height === null) return { kind: "unknown" };
      return { kind: "image", item, hash, width, height };
    }
    case "configured": {
      const settings = parseSettings(e.settings);
      return settings ? { kind: "configured", settings } : { kind: "unknown" };
    }
    case "queue":
      return { kind: "queue", queue: parseQueue(e.queue) };
    case "questionRequested": {
      const question = parseQuestionRequest(e.question);
      return question ? { kind: "questionRequested", question } : { kind: "unknown" };
    }
    case "questionResolved": {
      const id = idOf(e.id);
      return id === null
        ? { kind: "unknown" }
        : { kind: "questionResolved", id, answered: e.answered === true };
    }
    case "planProposed":
      return { kind: "planProposed", item, text };
    case "compacted":
      return {
        kind: "compacted",
        automatic: e.automatic === true,
        tokensBefore: num(e.tokensBefore),
      };
    case "usageLimit":
      return {
        kind: "usageLimit",
        reached: e.reached === true,
        usedPercent: num(e.usedPercent),
        resetsAt: num(e.resetsAt),
      };
    case "checkpoint":
      if (typeof e.prompt !== "number") return { kind: "unknown" };
      return {
        kind: "checkpoint",
        prompt: e.prompt,
        files: e.files === true,
        rewind: e.rewind === true,
        fork: e.fork === true,
      };
    case "rewound":
      if (typeof e.to !== "number") return { kind: "unknown" };
      return { kind: "rewound", to: e.to, files: e.files === true };
    case "background":
      return { kind: "background", background: parseBackground(e.background) };
    case "delegated": {
      const thread = parseThreadRef(e.thread);
      return thread ? { kind: "delegated", thread } : { kind: "unknown" };
    }
    case "held":
      return { kind: "held", held: parseHeld(e.held) };
    case "pullRequests":
      return { kind: "pullRequests", pullRequests: list(e.pullRequests, parsePullRequest) };
    default:
      return typeof e.index === "number"
        ? { kind: "unknown", index: e.index }
        : { kind: "unknown" };
  }
}

/** A `{label, title, url}` link; null when absent or unusable (only https URLs open). */
export function parseLink(value: unknown): ThreadLink | null {
  const l = obj(value);
  if (!l || typeof l.label !== "string" || l.label === "") return null;
  if (typeof l.url !== "string" || !l.url.startsWith("https://")) return null;
  return { label: l.label, title: str(l.title), url: l.url };
}

/** A record, or null when it has no usable seq. */
export function parseRecord(value: unknown): ThreadRecord | null {
  const r = obj(value);
  if (!r || typeof r.seq !== "number" || !Number.isFinite(r.seq)) return null;
  return { seq: r.seq, time: num(r.time), event: parseEvent(r.event) };
}

export function parseRecords(value: unknown): ThreadRecord[] {
  return list(value, parseRecord);
}

/**
 * A thread id on the same machine as `threadId`: the wire names threads by
 * their bare session id (`delegated`, `from`), the phone by "<machine>~<id>".
 */
export function siblingThreadId(threadId: string, bare: string): string {
  if (bare.includes("~")) return bare;
  const at = threadId.lastIndexOf("~");
  return at < 0 ? bare : `${threadId.slice(0, at + 1)}${bare}`;
}

/** The bare session id of a machine-prefixed thread id. */
export function threadSessionOf(threadId: string): string {
  return threadId.slice(threadId.lastIndexOf("~") + 1);
}

export function parseInfo(value: unknown): ThreadInfo {
  const i = obj(value) ?? {};
  return {
    agent: oneOf(i.agent, AGENTS, "other"),
    title: str(i.title),
    state: oneOf(i.state, STATES, "idle"),
    model: typeof i.model === "string" && i.model !== "" ? i.model : null,
    agentSession: typeof i.agentSession === "string" ? i.agentSession : null,
    pending: parseApprovals(i.pending),
    terminal: typeof i.terminal === "string" && i.terminal !== "" ? i.terminal : null,
    link: parseLink(i.link),
    settings: parseSettings(i.settings),
    queue: parseQueue(i.queue),
    pendingQuestions: list(i.pendingQuestions, parseQuestionRequest),
    background: parseBackground(i.background),
    held: parseHeld(i.held),
  };
}

/**
 * The app's own route for an Atur issue URL
 * (`https://app.diatur.com/<slug>/projects/<projectId>/issues/<seq>`), or null
 * for anything else (then the URL opens in the browser).
 */
export function issueRouteOf(
  url: string,
): { slug: string; projectId: string; issueId: string } | null {
  const m =
    /^https:\/\/app\.diatur\.com\/([^/?#]+)\/projects\/([^/?#]+)\/issues\/(\d+)\/?(?:[?#].*)?$/.exec(
      url,
    );
  if (!m) return null;
  return {
    slug: decodeURIComponent(m[1]!),
    projectId: decodeURIComponent(m[2]!),
    issueId: m[3]!,
  };
}

export function parseSummary(value: unknown): ThreadSummary | null {
  const t = obj(value);
  if (!t || typeof t.id !== "string" || t.id === "") return null;
  return {
    id: t.id,
    project: str(t.project),
    projectName: str(t.projectName),
    directory: str(t.directory),
    agent: oneOf(t.agent, AGENTS, "other"),
    title: str(t.title),
    state: oneOf(t.state, STATES, "idle"),
    live: t.live === true,
    background: num(t.background),
    parent: typeof t.parent === "string" && t.parent !== "" ? t.parent : null,
    pullRequest: parseSummaryPullRequest(t.pullRequest),
  };
}

function parseProject(value: unknown): ThreadProject | null {
  const p = obj(value);
  if (!p || typeof p.id !== "string") return null;
  return {
    id: p.id,
    name: str(p.name, p.id),
    directory: str(p.directory),
    home: p.home === true,
  };
}

function parseAvailability(value: unknown): ThreadAgentAvailability | null {
  const a = obj(value);
  if (!a || typeof a.agent !== "string") return null;
  return {
    agent: oneOf(a.agent, AGENTS, "other"),
    available: a.available === true,
    reason: typeof a.reason === "string" && a.reason !== "" ? a.reason : null,
    models: list(a.models, parseModel),
  };
}

function parseMachine(value: unknown): ThreadMachine | null {
  const m = obj(value);
  if (!m || typeof m.machine !== "string") return null;
  return {
    machine: m.machine,
    name: str(m.name, m.machine),
    supported: m.supported === true,
    projects: Array.isArray(m.projects)
      ? m.projects.map(parseProject).filter((p): p is ThreadProject => p !== null)
      : [],
    agents: Array.isArray(m.agents)
      ? m.agents.map(parseAvailability).filter((a): a is ThreadAgentAvailability => a !== null)
      : [],
  };
}

/** GET /api/threads. */
export function parseThreadList(value: unknown): ThreadList {
  const body = obj(camelKeys(value)) ?? {};
  return {
    threads: Array.isArray(body.threads)
      ? body.threads.map(parseSummary).filter((t): t is ThreadSummary => t !== null)
      : [],
    machines: Array.isArray(body.machines)
      ? body.machines.map(parseMachine).filter((m): m is ThreadMachine => m !== null)
      : [],
  };
}

/** GET /api/threads/:id/history. */
export function parseHistory(value: unknown): ThreadHistory {
  const body = obj(camelKeys(value)) ?? {};
  return { records: parseRecords(body.records), moreBefore: body.moreBefore === true };
}

/** POST /api/threads. */
export function parseCreated(value: unknown): ThreadSummary | null {
  return parseSummary(obj(camelKeys(value))?.thread);
}

/** One stream frame from its JSON text; null for anything unusable. */
export function parseFrame(text: string): ThreadFrame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const f = obj(camelKeys(raw));
  if (!f) return null;
  switch (f.type) {
    case "opened":
      return {
        type: "opened",
        info: parseInfo(f.info),
        records: parseRecords(f.records),
        moreBefore: f.moreBefore === true,
        restart: typeof f.restart === "number" ? f.restart : null,
      };
    case "records":
      return { type: "records", records: parseRecords(f.records) };
    case "closed":
      return { type: "closed", reason: str(f.reason) };
    case "error":
      return { type: "error", message: str(f.message, "unknown error") };
    case "pong":
      return { type: "pong" };
    default:
      return null;
  }
}

/** WebSocket path of a thread's live stream, resuming after `after` when given. */
export function threadStreamPath(id: string, after: number | null): string {
  const query = new URLSearchParams();
  query.set("thread", id);
  if (after !== null && after > 0) query.set("after", String(after));
  return `/api/threads/stream?${query.toString()}`;
}
