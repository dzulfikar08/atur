/**
 * Outbound agent events: watches herdr's pane list and, when an agent pane
 * finishes a turn ("done") or needs the human ("blocked"), POSTs one event to
 * the Atur Worker, which fans it out as a push notification.
 *
 * The tracker is pure (no timers, no I/O) so the settle/cancel rules are
 * testable; AgentEventWatcher owns polling and delivery.
 */
import { open } from "node:fs/promises";
import type { AgentStatus, PaneBackend, PaneSummary, ThreadBackend } from "./backend";
import { DEFAULT_ATUR_URL } from "./connect";

export type { AgentStatus } from "./backend";
export type EventStatus = "done" | "blocked";

export interface TrackedPane {
  pane_id: string;
  agent: string | null;
  agent_status: AgentStatus;
  cwd: string | null;
  title: string | null;
  session_path: string | null;
}

export interface AgentTransition {
  pane_id: string;
  status: EventStatus;
  agent: string;
  cwd: string | null;
  title: string | null;
  session_path: string | null;
}

export interface AgentEventsConfig {
  url: string;
  token: string;
}

const DETAIL_MAX = 180;
const TAIL_BYTES = 256 * 1024;

export function agentEventsConfigFromEnv(
  env: Record<string, string | undefined>,
): AgentEventsConfig | null {
  const token = env.BRIDGE_TOKEN ?? "";
  if (!token) return null;
  const url = (env.ATUR_URL || DEFAULT_ATUR_URL).replace(/\/+$/, "");
  return { url, token };
}

/** Strips omp's `π <spinner|>` title prefix; other titles pass through trimmed. */
export function cleanAgentTitle(raw: string | null): string | null {
  if (raw === null) return null;
  let t = raw.trim();
  if (t.startsWith("π")) {
    t = t.slice(1).trimStart();
    const first = [...t][0];
    if (first !== undefined && (first === ">" || /^[\u2800-\u28ff]$/.test(first))) {
      t = t.slice(first.length);
    }
    t = t.trim();
  }
  return t === "" ? null : t;
}

interface PaneState {
  status: AgentStatus;
  pending: { kind: EventStatus; since: number } | null;
}

const READY = new Set<AgentStatus>(["idle", "done"]);

export class AgentStateTracker {
  private readonly panes = new Map<string, PaneState>();
  private readonly settleMs: number;

  constructor(opts: { settleMs?: number } = {}) {
    this.settleMs = opts.settleMs ?? 3000;
  }

  observe(panes: TrackedPane[], now: number): AgentTransition[] {
    const out: AgentTransition[] = [];
    const seen = new Set<string>();
    for (const pane of panes) {
      if (pane.agent === null) continue;
      seen.add(pane.pane_id);
      const status = pane.agent_status;
      const state = this.panes.get(pane.pane_id);
      if (!state) {
        this.panes.set(pane.pane_id, { status, pending: null });
        continue;
      }
      if (status !== state.status) {
        const prev = state.status;
        if (status === "working") {
          state.pending = null;
        } else if (READY.has(status) && (prev === "working" || prev === "blocked")) {
          state.pending = { kind: "done", since: now };
        } else if (status === "blocked") {
          state.pending = { kind: "blocked", since: now };
        } else if (prev === "done" && status === "idle") {
          if (state.pending?.kind === "done") state.pending = null;
        }
        state.status = status;
      }
      const p = state.pending;
      if (p && now - p.since >= this.settleMs) {
        const qualifies = p.kind === "blocked" ? status === "blocked" : READY.has(status);
        state.pending = null;
        if (qualifies) {
          out.push({
            pane_id: pane.pane_id,
            status: p.kind,
            agent: pane.agent,
            cwd: pane.cwd,
            title: pane.title,
            session_path: pane.session_path,
          });
        }
      }
    }
    for (const id of this.panes.keys()) if (!seen.has(id)) this.panes.delete(id);
    return out;
  }
}

/**
 * Session id of an agent transcript (omp: `<timestamp>_<uuid>.jsonl` -> the
 * uuid), the key the Worker and the atur-usage hook share to tie a pane's
 * events to its issue link.
 */
export function sessionIdFromPath(path: string | null): string | null {
  if (!path) return null;
  const base = (path.split("/").pop() ?? "").replace(/\.jsonl?$/i, "");
  const id = base.includes("_") ? base.slice(base.indexOf("_") + 1) : base;
  return id || null;
}

function collapse(text: string): string | null {
  // Notifications render plain text: drop markdown emphasis and code ticks.
  const s = text
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  return s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX - 1)}…` : s;
}

async function readTail(path: string): Promise<string> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl < 0 ? "" : text.slice(nl + 1);
    }
    return text;
  } finally {
    await fh.close();
  }
}

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null;
}

/** Best-effort one-line context from an omp session file; null on any problem. */
export async function readSessionDetail(path: string, status: EventStatus): Promise<string | null> {
  try {
    const lines = (await readTail(path)).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObj(entry) || !isObj(entry.message) || entry.message.role !== "assistant") continue;
      const content = entry.message.content;
      if (!Array.isArray(content)) continue;
      if (status === "blocked") {
        for (let j = content.length - 1; j >= 0; j--) {
          const part: unknown = content[j];
          if (!isObj(part) || part.type !== "toolCall" || part.name !== "ask") continue;
          const questions = isObj(part.arguments) ? part.arguments.questions : undefined;
          const q =
            Array.isArray(questions) && isObj(questions[0]) ? questions[0].question : undefined;
          if (typeof q === "string") return collapse(q);
        }
      } else {
        const text = content
          .map((p: unknown) =>
            isObj(p) && p.type === "text" && typeof p.text === "string" ? p.text : "",
          )
          .join(" ");
        const detail = collapse(text);
        if (detail) return detail;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** What the Worker turns into a thread push (ATUR-9); `thread_id` is the bridge-local session id. */
export interface ThreadEvent {
  type: "thread";
  thread_id: string;
  status: EventStatus;
  agent: string;
  title: string | null;
  approval_id: string | null;
  approval_title: string | null;
  /**
   * For "blocked" with no approval waiting: the first waiting question (bridge
   * 0.6.0). `question_text` is its first part's text, cut like an approval title.
   */
  question_id?: string | null;
  question_text?: string | null;
  /**
   * For "done": the finished turn's last record (its `turnFinished`), so the
   * Worker reads that turn even when a new prompt started another (ATUR-11).
   */
  turn_seq?: number | null;
}

/** Records read back looking for the finished turn's end. */
const TURN_END_LOOKBACK = 64;

/** Seq of the thread's last `turnFinished` (else its last record), or null. */
export async function lastTurnSeq(threads: ThreadBackend, id: string): Promise<number | null> {
  const page = await threads.threadHistory(id, Number.MAX_SAFE_INTEGER, TURN_END_LOOKBACK);
  const records = page.records;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]!.event.kind === "turnFinished") return records[i]!.seq;
  }
  return records.at(-1)?.seq ?? null;
}

/** The longest question text a push carries (the Worker cuts approval titles at 300). */
const QUESTION_TEXT_MAX = 300;

function questionText(text: string): string | null {
  const s = text.replace(/\s+/g, " ").trim();
  if (!s) return null;
  const chars = [...s];
  return chars.length > QUESTION_TEXT_MAX
    ? `${chars.slice(0, QUESTION_TEXT_MAX - 1).join("")}…`
    : s;
}

/**
 * What a blocked thread waits for, as `approvalPushed` remembers it: an
 * approval by its id, a question as `question:<id>` (the two id spaces differ).
 */
export function waitingKey(event: ThreadEvent): string | null {
  if (event.approval_id) return event.approval_id;
  if (event.question_id) return `question:${event.question_id}`;
  return null;
}

/**
 * The push event for a thread transition, from the thread's info read after it.
 * Null for a "blocked" thread whose approvals and questions were all answered meanwhile.
 * A waiting approval comes first; with none, the first waiting question.
 */
export async function threadEvent(
  threads: ThreadBackend,
  t: AgentTransition,
): Promise<ThreadEvent | null> {
  const info = await threads.threadInfo(t.pane_id);
  const approval = info.pending[0] ?? null;
  const question = approval ? null : (info.pendingQuestions[0] ?? null);
  if (t.status === "blocked" && !approval && !question) return null;
  let turnSeq: number | null = null;
  if (t.status === "done") {
    try {
      turnSeq = await lastTurnSeq(threads, t.pane_id);
    } catch (e) {
      console.error(`agent-events: thread ${t.pane_id} history failed:`, e);
    }
  }
  return {
    type: "thread",
    thread_id: t.pane_id,
    status: t.status,
    agent: info.agent,
    title: info.title.trim() || null,
    approval_id: t.status === "blocked" ? (approval?.id ?? null) : null,
    approval_title: t.status === "blocked" ? (approval?.title ?? null) : null,
    ...(t.status === "blocked" && question
      ? {
          question_id: question.id,
          question_text: questionText(
            question.questions[0]?.text || question.questions[0]?.header || "",
          ),
        }
      : {}),
    ...(t.status === "done" ? { turn_seq: turnSeq } : {}),
  };
}

/** Delivery over the relay socket (see connect.ts) instead of HTTP. */
export interface EventRelay {
  sendEvent(event: unknown): boolean;
}

export class AgentEventWatcher {
  private readonly tracker: AgentStateTracker;
  /** Agent threads, tracked by session id apart from panes (a separate id space). */
  private readonly threadTracker: AgentStateTracker;
  /** What a thread waited for when last pushed while it stays blocked (see `waitingKey`). */
  private readonly approvalPushed = new Map<string, string>();
  /** `pollThreads` revision of the last look at blocked threads' approvals. */
  private threadRevision: string | null = null;
  private readonly pollMs: number;
  private readonly relay: EventRelay | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private pollFailing = false;

  /**
   * With `opts.relay` set, events travel as `event` frames over the relay
   * socket and nothing is POSTed; otherwise they go to `config.url` over HTTP
   * (the owner's tunnel setup).
   */
  constructor(
    private readonly config: AgentEventsConfig | null,
    private readonly backend: PaneBackend,
    opts: { pollMs?: number; settleMs?: number; relay?: EventRelay } = {},
  ) {
    this.tracker = new AgentStateTracker({ settleMs: opts.settleMs });
    this.threadTracker = new AgentStateTracker({ settleMs: opts.settleMs });
    this.pollMs = opts.pollMs ?? (Number(process.env.AGENT_POLL_MS) || 2000);
    this.relay = opts.relay ?? null;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.pollMs);
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      let panes: PaneSummary[];
      try {
        panes = await this.backend.pollPanes();
        this.pollFailing = false;
      } catch (e) {
        if (!this.pollFailing) console.error("agent-events: pane list failed:", e);
        this.pollFailing = true;
        return;
      }
      const byId = new Map<string, TrackedPane>();
      for (const p of panes) {
        byId.set(p.id, {
          pane_id: p.id,
          agent: p.agent,
          agent_status: p.agentStatus ?? "unknown",
          cwd: p.cwd,
          title: cleanAgentTitle(p.title),
          session_path: p.agentSessionPath,
        });
      }
      for (const t of this.tracker.observe([...byId.values()], Date.now())) {
        await this.send(t);
      }
      await this.tickThreads();
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Thread pushes travel only over the relay: the Worker's legacy HTTP route
   * binds events to workspaces by pane cwd, which threads do not have.
   */
  private async tickThreads(): Promise<void> {
    const threads = this.backend.threads;
    if (!threads || !this.relay) return;
    let poll: { revision: string; threads: { id: string; state: AgentStatus }[] };
    try {
      poll = await threads.pollThreads();
    } catch {
      return; // the pane poll above reports a server that is down
    }
    const tracked = poll.threads.map((s): TrackedPane => ({
      pane_id: s.id,
      agent: "thread",
      agent_status: s.state,
      cwd: null,
      title: null,
      session_path: null,
    }));
    // A thread that left "blocked" (or went away) asks afresh next time.
    const blockedNow = new Set(poll.threads.filter((s) => s.state === "blocked").map((s) => s.id));
    for (const id of this.approvalPushed.keys()) {
      if (!blockedNow.has(id)) this.approvalPushed.delete(id);
    }
    const transitions = this.threadTracker.observe(tracked, Date.now());
    for (const t of transitions) await this.sendThread(threads, t, null);

    // A thread can stay "blocked" from one approval or question to the next (one
    // answered, another already waiting): the state never changes, so look at what
    // it waits for first, but only once something changed since the last look.
    if (poll.revision === this.threadRevision) return;
    this.threadRevision = poll.revision;
    const fresh = new Set(transitions.map((t) => t.pane_id));
    for (const [id, last] of this.approvalPushed) {
      if (fresh.has(id)) continue;
      const t: AgentTransition = {
        pane_id: id,
        status: "blocked",
        agent: "thread",
        cwd: null,
        title: null,
        session_path: null,
      };
      await this.sendThread(threads, t, last);
    }
  }

  /** Pushes a thread transition; a "blocked" one only when what it waits for is not `skip`. */
  private async sendThread(
    threads: ThreadBackend,
    t: AgentTransition,
    skip: string | null,
  ): Promise<void> {
    let event: ThreadEvent | null;
    try {
      event = await threadEvent(threads, t);
    } catch (e) {
      console.error(`agent-events: thread ${t.pane_id} info failed:`, e);
      return;
    }
    const waiting = event ? waitingKey(event) : null;
    if (!event || (skip !== null && waiting === skip)) return;
    if (event.status === "blocked" && waiting) this.approvalPushed.set(t.pane_id, waiting);
    const sent = this.relay?.sendEvent(event) ?? false;
    console.log(
      `agent-events: thread ${t.pane_id} ${t.status} → relay${sent ? "" : " (queued, offline)"}`,
    );
  }

  private async send(t: AgentTransition): Promise<void> {
    const detail =
      t.agent === "omp" && t.session_path
        ? await readSessionDetail(t.session_path, t.status)
        : null;
    const body = {
      pane_id: t.pane_id,
      status: t.status,
      agent: t.agent,
      cwd: t.cwd,
      title: t.title,
      detail,
      session_id: sessionIdFromPath(t.session_path),
    };
    if (this.relay) {
      const sent = this.relay.sendEvent(body);
      console.log(
        `agent-events: ${t.pane_id} ${t.status} → relay${sent ? "" : " (queued, offline)"}`,
      );
      return;
    }
    if (!this.config) return;
    try {
      const res = await fetch(`${this.config.url}/api/bridge/agent-events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": this.config.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      console.log(`agent-events: ${t.pane_id} ${t.status} → ${res.status}`);
    } catch (e) {
      console.error(`agent-events: ${t.pane_id} ${t.status} failed:`, e);
    }
  }
}
