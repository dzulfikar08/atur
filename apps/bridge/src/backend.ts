/**
 * The terminal multiplexer the bridge drives. Everything the hubs need from
 * herdr, tmux or Atur Terminal goes through this one interface, so the wire protocol to the
 * app (hub.ts, observe.ts) and the push-event poller (agent-events.ts) never
 * learn which backend is underneath.
 */
import type { GridSize } from "./sizer";
import type { WorktreeJson, WorktreeRequest } from "./worktree-git";
import type {
  AccessName,
  AgentName,
  DecisionName,
  SettingsJson,
  ThreadInfoJson,
  ThreadLinkJson,
  ThreadListJson,
  ThreadOpenedJson,
  ThreadPageJson,
  ThreadRecordJson,
  ThreadState,
  ThreadSummaryJson,
} from "./thread-json";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface PaneSummary {
  id: string;
  workspaceId: string;
  workspaceLabel: string;
  tabId: string;
  cwd: string | null;
  title: string | null;
  /** Agent running in the pane (`omp`, `claude`, `codex`, ...); null for a plain shell. */
  agent: string | null;
  agentStatus: AgentStatus | null;
  /** Path of the agent's session transcript, when the backend knows it. */
  agentSessionPath: string | null;
  /** Backend change counter; 0 when the backend has none. */
  revision: number;
  /** Backend-native pane record, echoed verbatim in the `hello` frame when present. */
  raw?: Record<string, unknown>;
}

/** The visible grid as ANSI rows joined by `\r\n`, plus the backend's change counter. */
export interface ScreenRead {
  text: string;
  revision: number;
}

/** The pane no longer exists (agent exited, window closed). Anything else is transient. */
export class PaneGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaneGoneError";
  }
}

/** The request clashes with existing state (e.g. a tmux session of that name already exists). */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/** The request itself is invalid for this backend (answered 400). */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** The terminal server cannot run agent threads (another backend, an older or agent-less server). */
export class ThreadsUnsupportedError extends Error {
  constructor(message = "agent threads need an Atur Terminal server that can start an agent") {
    super(message);
    this.name = "ThreadsUnsupportedError";
  }
}

export type SplitDirection = "right" | "down";

/** A herdr workspace / tmux session / Atur Terminal project, folded from its panes. */
export interface WorkspaceSummary {
  id: string;
  label: string;
  /** cwd of the workspace's first pane. */
  cwd: string | null;
  paneCount: number;
}

export interface CreatedWorkspace {
  workspace: WorkspaceSummary;
  /** The workspace's first (root) pane. */
  pane: PaneSummary;
}

/** Workspaces in first-seen pane order; a workspace always has at least one pane. */
export function workspacesOf(panes: readonly PaneSummary[]): WorkspaceSummary[] {
  const byId = new Map<string, WorkspaceSummary>();
  for (const pane of panes) {
    const known = byId.get(pane.workspaceId);
    if (known) known.paneCount += 1;
    else {
      byId.set(pane.workspaceId, {
        id: pane.workspaceId,
        label: pane.workspaceLabel,
        cwd: pane.cwd,
        paneCount: 1,
      });
    }
  }
  return [...byId.values()];
}

export interface StartThreadOptions {
  /** Project uuid; the server's Home project when absent. */
  project?: string;
  agent: Exclude<AgentName, "other">;
  model?: string;
  access: AccessName;
  prompt: string;
  /** What the thread works on (an Atur issue); checked by threads.ts. */
  link?: ThreadLinkJson;
}

/** The user's answer to one question: the option labels chosen and the text typed. */
export interface QuestionAnswer {
  selected: string[];
  text: string | null;
}

/** What to do with a queued prompt. */
export type QueueAction = "remove" | "sendNow";

export interface ThreadStreamHandlers {
  /** The thread's state and latest records; called once, before any `onRecords`. */
  onOpened(opened: ThreadOpenedJson): void;
  /** Records after the ones already delivered, in order. */
  /**
   * Records after the ones already delivered, in order. `ack` tells the server
   * they were consumed; it sends more only after that, so call it once they are
   * on their way to the client (not merely buffered without bound).
   */
  onRecords(records: ThreadRecordJson[], ack: () => void): void;
  /** The channel ended (thread moved to a terminal, ended, server gone); empty reason = normal end. */
  onClosed(reason: string): void;
  /** The stream broke without the thread ending (connection to the server lost): reopen with `after`. */
  onLost(message: string): void;
}

export interface ThreadSubscription {
  close(): void;
}

/**
 * Agent threads (Atur Terminal sessions that drive a coding agent through its
 * protocol). Thread ids are the server's decimal session ids. Unknown ids throw
 * PaneGoneError, invalid input InputError.
 */
export interface ThreadBackend {
  listThreads(): Promise<ThreadListJson>;
  startThread(opts: StartThreadOptions): Promise<ThreadSummaryJson>;
  /**
   * Starts a thread in a new Git worktree of `opts.project` (or of the
   * repository it is a worktree of). Fails rather than start anywhere else.
   * `signal` aborts before the thread starts (the caller gave up). Absent on
   * backends that can't: the bridge then does not announce `thread-worktree`.
   */
  startThreadInWorktree?(
    opts: StartThreadOptions & { project: string },
    worktree: WorktreeRequest,
    signal?: AbortSignal,
  ): Promise<{ thread: ThreadSummaryJson; worktree: WorktreeJson }>;
  threadHistory(id: string, before: number, max: number): Promise<ThreadPageJson>;
  /** `steer` sends it into the running turn; otherwise it waits in the thread's queue. */
  promptThread(id: string, text: string, steer?: boolean): Promise<void>;
  /** Answers a question the thread waits for: one answer per question in order; null declines. */
  answerQuestion(id: string, question: string, answers: QuestionAnswer[] | null): Promise<void>;
  /** Removes a queued prompt, or sends it now. `prompt` is its id (a decimal u64). */
  changeQueued(id: string, prompt: string, action: QueueAction): Promise<void>;
  /** Lets held prompts and reports from other threads in again (`GoOn`). */
  resumeThread(id: string): Promise<void>;
  /** Takes the conversation back to before the prompt record `prompt`; `text` is sent from there. */
  rewindThread(
    id: string,
    prompt: number,
    restoreFiles: boolean,
    text: string | null,
  ): Promise<void>;
  /** Changes the thread's settings, merged over its current ones, from its next turn on. */
  configureThread(id: string, change: Partial<SettingsJson>): Promise<void>;
  interruptThread(id: string): Promise<void>;
  answerThread(id: string, approval: string, decision: DecisionName): Promise<void>;
  /** Links the thread to an issue, or unlinks it with null. */
  setThreadLink(id: string, link: ThreadLinkJson | null): Promise<void>;
  /** An image the thread's records refer to, or its thumbnail, as WebP bytes. */
  threadImage(id: string, hash: string, thumbnail: boolean): Promise<Uint8Array>;
  /** Opens the thread's record stream; `after` is the last record the client has. */
  openThread(
    id: string,
    after: number | null,
    handlers: ThreadStreamHandlers,
  ): Promise<ThreadSubscription>;
  /**
   * The current activity state of every thread, from cached state (cheap; for
   * the event poller). `revision` changes whenever activity changes or an
   * approval was answered through this backend: only then can a thread that
   * stays blocked be waiting for a different approval.
   */
  pollThreads(): Promise<{ revision: string; threads: { id: string; state: ThreadState }[] }>;
  /** Title, agent and pending approvals of one thread (opens it briefly). */
  threadInfo(id: string): Promise<ThreadInfoJson>;
}

export interface PaneBackend {
  readonly kind: "herdr" | "tmux" | "atur-terminal";
  /** Every pane with its workspace label, for `GET /panes`. */
  listPanes(): Promise<PaneSummary[]>;
  /** Cheapest full pane list, for the event poller; `workspaceLabel` may be empty. */
  pollPanes(): Promise<PaneSummary[]>;
  /** Throws PaneGoneError when the pane does not exist. */
  getPane(id: string, timeoutMs?: number): Promise<PaneSummary>;
  readVisible(id: string): Promise<ScreenRead>;
  /** The last `lines` rows including host scrollback, oldest first, ANSI. */
  readHistory(id: string, lines: number): Promise<string[]>;
  /** Pane grid size; null when unavailable (callers keep what they have). */
  geometry(id: string): Promise<GridSize | null>;
  /** Literal text, never key presses; newlines stay newlines. */
  sendText(id: string, text: string): Promise<void>;
  /** Key presses by herdr key name ("enter", "ctrl+c", "shift+tab", ...). */
  sendKeys(id: string, keys: string[]): Promise<void>;
  /** A phone viewer (keyed by its socket) wants the pane laid out at `size`. */
  resize(holder: unknown, id: string, size: GridSize): Promise<void>;
  /** New workspace (tmux: detached session) whose first pane starts in `cwd`; `cwd` is already validated. */
  createWorkspace(opts: { cwd: string; label?: string }): Promise<CreatedWorkspace>;
  /** Split `id`; the new pane starts in `cwd`, default the source pane's cwd. Throws PaneGoneError when `id` is gone. */
  splitPane(id: string, direction: SplitDirection, cwd?: string): Promise<PaneSummary>;
  /** Close the pane and stop whatever runs in it. Throws PaneGoneError when it is already gone. */
  closePane(id: string): Promise<void>;
  /** A viewer opened the pane: whatever it was showing as unseen ("done") counts as seen, for every client. */
  acknowledge?(id: string): Promise<void>;
  /** The viewer left or stopped asking; sizes are restored once nobody holds one. */
  release(holder: unknown): void;
  /**
   * Daemon shutdown: give every borrowed size back. A backend that has to talk to
   * its server to do that (Atur Terminal) returns a promise; a caller about to exit awaits it.
   */
  stop(): void | Promise<void>;
  /** Agent threads; absent on backends without them (herdr, tmux). */
  readonly threads?: ThreadBackend;
}

/** herdr socket path; shared by the herdr client and backend auto-detection. */
export function herdrSocketPath(env: Record<string, string | undefined> = process.env): string {
  return env.HERDR_SOCKET ?? `${env.HOME}/.config/herdr/herdr.sock`;
}
