// A thread's records as the entries its screen shows: prompts, replies,
// reasoning, tool calls, file changes, diffs, approvals and notices. A port of
// the desktop app's reducer (atur-terminal crates/muxy-app/src/views/thread/
// transcript.rs), plus what the phone needs on top: older pages prepended,
// `restart` from the stream, and stable entry ids for the list.

import {
  EMPTY_QUEUE,
  NO_BACKGROUND,
  type PromptFrom,
  type ThreadApproval,
  type ThreadBackground,
  type ThreadCheckpoint,
  type ThreadDecision,
  type ThreadEvent,
  type ThreadFileChange,
  type ThreadHeld,
  type ThreadImageRef,
  type ThreadLink,
  type ThreadPullRequest,
  type ThreadQuestionRequest,
  type ThreadQueue,
  type ThreadRecord,
  type ThreadRef,
  type ThreadSettings,
  type ThreadState,
  type ThreadToolKind,
  type ThreadUsage,
} from "@/lib/thread-wire";

/** How an approval ended: still waiting, the decision, or withdrawn (turn ended first). */
export type ApprovalAnswer = "waiting" | "withdrawn" | ThreadDecision;
/** How a question ended. */
export type QuestionReply = "waiting" | "answered" | "skipped";
export type NoticeTone = "info" | "warning" | "error";

/** `id` is the seq of the record that created the entry: stable across pages and reloads. */
export type ThreadEntry =
  | {
      kind: "prompt";
      id: string;
      text: string;
      images?: ThreadImageRef[];
      /** Sent into a running turn. */
      steer?: true;
      /** Another thread or a pull request sent it, not the user. */
      from?: PromptFrom;
    }
  | { kind: "reply"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string }
  | {
      kind: "tool";
      id: string;
      tool: ThreadToolKind;
      title: string;
      output: string;
      /** null while it runs. */
      ok: boolean | null;
      /** The approval it was allowed by, folded into this row. */
      approval?: ApprovalAnswer;
    }
  | { kind: "files"; id: string; changes: ThreadFileChange[] }
  /** The diff of a turn's changes, the latest one the agent reported. */
  | { kind: "diff"; id: string; diff: string }
  | {
      kind: "approval";
      id: string;
      approval: ThreadApproval;
      answer: ApprovalAnswer;
      /** Allowed and shown on its tool's row instead: the screen leaves it out. */
      folded?: true;
    }
  | { kind: "question"; id: string; question: ThreadQuestionRequest; reply: QuestionReply }
  | { kind: "plan"; id: string; item: string; text: string }
  | { kind: "notice"; id: string; tone: NoticeTone; text: string }
  /** The agent handed work to another thread on the same machine; `thread.id` is bare. */
  | { kind: "delegated"; id: string; thread: ThreadRef }
  /** A usage limit was reached or neared; `resetsAt` Unix seconds, 0 = unknown. */
  | { kind: "limit"; id: string; reached: boolean; usedPercent: number; resetsAt: number }
  /** An image of a tool call or message; `hash` names it on the thread's image route. */
  | { kind: "image"; id: string; hash: string; width: number; height: number };

type Part = "reply" | "reasoning" | "tool" | "files" | "plan";

/** What the stream's `opened` frame says about the thread right now. */
export interface ThreadSnapshot {
  state: ThreadState;
  title: string;
  pending: readonly ThreadApproval[];
  terminal?: string | null;
  link?: ThreadLink | null;
  settings?: ThreadSettings | null;
  queue?: ThreadQueue;
  pendingQuestions?: readonly ThreadQuestionRequest[];
  background?: ThreadBackground;
  held?: ThreadHeld | null;
}

/** The thread facts that both records and the `opened` snapshot set. */
interface Live {
  pending: readonly ThreadApproval[];
  questions: readonly ThreadQuestionRequest[];
  state: ThreadState | null;
  title: string | null;
  terminal: string | null;
  link: ThreadLink | null;
  settings: ThreadSettings | null;
  queue: ThreadQueue;
  background: ThreadBackground;
  held: ThreadHeld | null;
}
type LiveKey = keyof Live;
const LIVE_KEYS: readonly LiveKey[] = [
  "pending",
  "questions",
  "state",
  "title",
  "terminal",
  "link",
  "settings",
  "queue",
  "background",
  "held",
];

/** The seq of the record that created an entry. */
export function entrySeq(entry: ThreadEntry): number {
  return Number(entry.id);
}

/**
 * The records the conversation still has: a `rewound` hides those from its
 * prompt (`to`) up to, not including, its own record. They stay on the
 * server, but as far as the conversation goes they no longer happened.
 */
export function visibleRecords(records: readonly ThreadRecord[]): readonly ThreadRecord[] {
  const hidden: [number, number][] = [];
  for (const record of records) {
    if (record.event.kind === "rewound") hidden.push([record.event.to, record.seq]);
  }
  if (hidden.length === 0) return records;
  return records.filter((r) => !hidden.some(([to, at]) => r.seq >= to && r.seq < at));
}

/**
 * The entries of a thread, built from its records in seq order. Mutable like
 * the Rust original, but every change replaces the `entries` array and the
 * changed entry objects, so React sees new references exactly where things
 * changed (memoized rows of untouched entries don't re-render).
 */
export class ThreadTranscript implements Live {
  entries: readonly ThreadEntry[] = [];
  /** The approvals waiting for an answer, oldest first. */
  pending: readonly ThreadApproval[] = [];
  /** The questions waiting for an answer, oldest first. */
  questions: readonly ThreadQuestionRequest[] = [];
  /** The agent's state as far as the records (and the last snapshot) tell. */
  state: ThreadState | null = null;
  title: string | null = null;
  usage: ThreadUsage | null = null;
  /** The terminal session the conversation is in (ATUR-10); prompts wait until it comes back. */
  terminal: string | null = null;
  /** The issue the thread works on (ATUR-11). */
  link: ThreadLink | null = null;
  /** Model, effort, access and plan mode; null until the bridge says. */
  settings: ThreadSettings | null = null;
  /** Prompts waiting for the running turn. */
  queue: ThreadQueue = EMPTY_QUEUE;
  /** What the agent runs in the background. */
  background: ThreadBackground = NO_BACKGROUND;
  /** What other threads sent waits for the user's "Go on". */
  held: ThreadHeld | null = null;
  pullRequests: readonly ThreadPullRequest[] = [];
  /** Bumped on every change, including state/title/usage that leave entries alone. */
  version = 0;

  /** Every record applied, in seq order, hidden ones too; kept so pages and restarts can rebuild. */
  private records: ThreadRecord[] = [];
  private work: ThreadEntry[] = [];
  private items = new Map<string, number>();
  private turnDiff: number | null = null;
  private approvals = new Map<string, number>();
  private questionIndex = new Map<string, number>();
  /** Approval entries by the tool item they are about, to fold allowed ones into the tool row. */
  private approvalItems = new Map<string, number>();
  private checkpoints = new Map<number, ThreadCheckpoint>();
  /** The last snapshot and the seq it was taken at: newer than any record up to that seq. */
  private snapshot: { seq: number; live: Partial<Live> } | null = null;
  /** The seq of the last record that set each live fact. */
  private touched = new Map<LiveKey, number>();
  private seq = 0;

  /** Highest seq applied; 0 before any. */
  get lastSeq(): number {
    return this.records.at(-1)?.seq ?? 0;
  }

  /** Lowest seq held; null before any (the `before` of the next history page). */
  get firstSeq(): number | null {
    return this.records[0]?.seq ?? null;
  }

  /**
   * Adds records after those it has; older or repeated ones are skipped.
   * Returns the index of the first entry that changed or was added
   * (`entries.length` when none did).
   */
  apply(records: readonly ThreadRecord[]): number {
    const fresh: ThreadRecord[] = [];
    for (const record of records) {
      if (record.seq <= (fresh.at(-1)?.seq ?? this.lastSeq)) continue;
      fresh.push(record);
    }
    if (fresh.length === 0) return this.entries.length;
    // Going back hides records already shown: build again from all of them.
    if (fresh.some((r) => r.event.kind === "rewound")) {
      this.rebuild([...this.records, ...fresh]);
      return 0;
    }
    return this.applyVisible(fresh);
  }

  private applyVisible(records: readonly ThreadRecord[]): number {
    this.work = this.entries.slice();
    const before = this.version;
    let first = this.work.length;
    for (const record of records) {
      this.records.push(record);
      this.version += 1;
      this.seq = record.seq;
      const changed = this.event(record.event, String(record.seq));
      if (changed !== null) first = Math.min(first, changed);
    }
    if (this.version !== before) this.entries = this.work;
    return first;
  }

  /** Older records (a history page) go in front; the entries are rebuilt from all of them. */
  prepend(records: readonly ThreadRecord[]): void {
    const first = this.firstSeq;
    const older = records
      .filter((r) => first === null || r.seq < first)
      .sort((a, b) => a.seq - b.seq);
    const unique = older.filter((r, i) => i === 0 || r.seq !== older[i - 1]!.seq);
    if (unique.length === 0) return;
    this.rebuild([...unique, ...this.records]);
  }

  /** The stream's `restart`: drop every record with seq >= `seq` and rebuild from the rest. */
  restart(seq: number): void {
    if (this.lastSeq < seq) return;
    this.rebuild(this.records.filter((r) => r.seq < seq));
  }

  /**
   * Takes the state an `opened` frame reports, after its records were applied:
   * it is the server's view, newer than whatever the records alone told.
   */
  setSnapshot(snapshot: ThreadSnapshot): void {
    const live: Partial<Live> = {
      pending: snapshot.pending.slice(),
      state: snapshot.state,
    };
    if (snapshot.title) live.title = snapshot.title;
    if (snapshot.terminal !== undefined) live.terminal = snapshot.terminal;
    if (snapshot.link !== undefined) live.link = snapshot.link;
    if (snapshot.settings !== undefined && snapshot.settings !== null) {
      live.settings = snapshot.settings;
    }
    if (snapshot.queue !== undefined) live.queue = snapshot.queue;
    if (snapshot.pendingQuestions !== undefined) {
      live.questions = snapshot.pendingQuestions.slice();
    }
    if (snapshot.background !== undefined) live.background = snapshot.background;
    if (snapshot.held !== undefined) live.held = snapshot.held;
    this.snapshot = { seq: this.lastSeq, live };
    Object.assign(this, live);
    this.version += 1;
  }

  /** Index of the approval's entry, or -1. */
  approvalIndex(id: string): number {
    return this.approvals.get(id) ?? -1;
  }

  /** What the checkpoint of the prompt with this seq allows, if the records say. */
  checkpoint(prompt: number): ThreadCheckpoint | null {
    return this.checkpoints.get(prompt) ?? null;
  }

  /** Forget everything (a different thread). */
  clear(): void {
    this.snapshot = null;
    this.rebuild([]);
  }

  /**
   * Builds everything again from `records` (hidden ones skipped). A live fact
   * no record set since the last snapshot keeps the snapshot's value, and one
   * that comes out the same keeps its old object.
   */
  private rebuild(records: ThreadRecord[]): void {
    const old: Live = {
      pending: this.pending,
      questions: this.questions,
      state: this.state,
      title: this.title,
      terminal: this.terminal,
      link: this.link,
      settings: this.settings,
      queue: this.queue,
      background: this.background,
      held: this.held,
    };
    this.entries = [];
    this.work = [];
    this.pending = [];
    this.questions = [];
    this.state = null;
    this.title = null;
    this.usage = null;
    this.terminal = null;
    this.link = null;
    this.settings = null;
    this.queue = EMPTY_QUEUE;
    this.background = NO_BACKGROUND;
    this.held = null;
    this.pullRequests = [];
    this.items.clear();
    this.turnDiff = null;
    this.approvals.clear();
    this.questionIndex.clear();
    this.approvalItems.clear();
    this.checkpoints.clear();
    this.touched.clear();
    // Hidden records stay held (a restart or page may need them), but build nothing.
    const shown = new Set(visibleRecords(records));
    this.records = [];
    this.work = [];
    for (const record of records) {
      if (shown.has(record)) {
        this.seq = record.seq;
        this.event(record.event, String(record.seq));
      }
      this.records.push(record);
    }
    this.entries = this.work;
    const snapshot = this.snapshot;
    const live = this as unknown as Record<LiveKey, unknown>;
    for (const key of LIVE_KEYS) {
      if (snapshot && key in snapshot.live && (this.touched.get(key) ?? 0) <= snapshot.seq) {
        live[key] = snapshot.live[key];
      }
      if (same(live[key], old[key])) live[key] = old[key];
    }
    this.version += 1;
  }

  private touch(...keys: LiveKey[]): void {
    for (const key of keys) this.touched.set(key, this.seq);
  }

  private setState(state: ThreadState): void {
    this.state = state;
    this.touch("state");
  }

  /** Nothing left to answer: a blocked agent works on. */
  private unblock(): void {
    if (this.pending.length === 0 && this.questions.length === 0 && this.state === "blocked") {
      this.setState("working");
    }
  }

  /** The entry index the event changed or added. */
  private event(event: ThreadEvent, id: string): number | null {
    switch (event.kind) {
      case "prompt":
        return this.push({
          kind: "prompt",
          id,
          text: event.text,
          ...(event.images ? { images: event.images } : {}),
          ...(event.steer ? { steer: true as const } : {}),
          ...(event.from ? { from: event.from } : {}),
        });
      case "turnStarted":
        this.turnDiff = null;
        this.setState("working");
        return null;
      case "textDelta":
        return this.append("reply", event.item, event.text, id);
      case "text": {
        const index = this.item("reply", event.item, id);
        return this.update(index, (entry) =>
          entry.kind === "reply" ? { ...entry, text: event.text } : entry,
        );
      }
      case "reasoningDelta":
        return this.append("reasoning", event.item, event.text, id);
      case "toolStarted": {
        const known = this.items.has(`tool\0${event.item}`);
        const index = this.item("tool", event.item, id);
        const changed = this.update(index, (entry) =>
          entry.kind === "tool" ? { ...entry, tool: event.tool, title: event.title } : entry,
        );
        // An approval allowed before its tool showed up folds into it now.
        if (!known) this.fold(event.item);
        return changed;
      }
      case "toolOutput":
        return this.append("tool", event.item, event.text, id);
      case "toolFinished": {
        const index = this.item("tool", event.item, id);
        return this.update(index, (entry) =>
          entry.kind === "tool"
            ? { ...entry, ok: event.ok, output: event.output ?? entry.output }
            : entry,
        );
      }
      case "filesChanged": {
        const index = this.item("files", event.item, id);
        return this.update(index, (entry) =>
          entry.kind === "files" ? { ...entry, changes: event.changes } : entry,
        );
      }
      case "turnDiff": {
        if (this.turnDiff !== null) {
          return this.update(this.turnDiff, (entry) =>
            entry.kind === "diff" ? { ...entry, diff: event.diff } : entry,
          );
        }
        const index = this.push({ kind: "diff", id, diff: event.diff });
        this.turnDiff = index;
        return index;
      }
      case "approvalRequested": {
        const { approval } = event;
        this.setState("blocked");
        if (!this.pending.some((known) => known.id === approval.id)) {
          this.pending = [...this.pending, approval];
          this.touch("pending");
        }
        const index = this.push({ kind: "approval", id, approval, answer: "waiting" });
        this.approvals.set(approval.id, index);
        if (approval.item) this.approvalItems.set(approval.item, index);
        return index;
      }
      case "approvalResolved": {
        this.pending = this.pending.filter((approval) => approval.id !== event.id);
        this.touch("pending");
        this.unblock();
        const index = this.approvals.get(event.id);
        if (index === undefined) return null;
        const changed = this.update(index, (entry) =>
          entry.kind === "approval" ? { ...entry, answer: event.decision ?? "withdrawn" } : entry,
        );
        const entry = this.work[index];
        if (entry?.kind === "approval" && entry.approval.item) {
          const folded = this.fold(entry.approval.item);
          if (folded !== null) return Math.min(changed, folded);
        }
        return changed;
      }
      case "questionRequested": {
        const { question } = event;
        this.setState("blocked");
        if (!this.questions.some((known) => known.id === question.id)) {
          this.questions = [...this.questions, question];
          this.touch("questions");
        }
        const index = this.push({ kind: "question", id, question, reply: "waiting" });
        this.questionIndex.set(question.id, index);
        return index;
      }
      case "questionResolved": {
        this.questions = this.questions.filter((question) => question.id !== event.id);
        this.touch("questions");
        this.unblock();
        const index = this.questionIndex.get(event.id);
        if (index === undefined) return null;
        return this.update(index, (entry) =>
          entry.kind === "question"
            ? { ...entry, reply: event.answered ? "answered" : "skipped" }
            : entry,
        );
      }
      case "planProposed": {
        const index = this.item("plan", event.item, id);
        return this.update(index, (entry) =>
          entry.kind === "plan" ? { ...entry, text: event.text } : entry,
        );
      }
      case "configured":
        this.settings = event.settings;
        this.touch("settings");
        return this.push({
          kind: "notice",
          id,
          tone: "info",
          text: `Now using ${settingsSummary(event.settings)}`,
        });
      case "queue":
        this.queue = event.queue;
        this.touch("queue");
        return null;
      case "background":
        this.background = event.background;
        this.touch("background");
        return null;
      case "held":
        this.held = event.held;
        this.touch("held");
        return null;
      case "pullRequests":
        this.pullRequests = event.pullRequests;
        return null;
      case "checkpoint":
        this.checkpoints.set(event.prompt, {
          prompt: event.prompt,
          files: event.files,
          rewind: event.rewind,
          fork: event.fork,
        });
        return null;
      case "rewound": {
        // The server stopped the agent to go back; what is hidden can't be gone back to.
        this.background = NO_BACKGROUND;
        this.touch("background");
        // Deleting while iterating a Map is safe.
        for (const prompt of this.checkpoints.keys()) {
          if (prompt >= event.to) this.checkpoints.delete(prompt);
        }
        this.items.clear();
        this.turnDiff = null;
        return this.push({
          kind: "notice",
          id,
          tone: "info",
          text: event.files
            ? "Went back to an earlier message. Files restored; your files from before were saved first."
            : "Went back to an earlier message",
        });
      }
      case "compacted":
        return this.push({
          kind: "notice",
          id,
          tone: "info",
          text: event.automatic
            ? "The conversation was compacted to make room"
            : "The conversation was compacted",
        });
      case "usageLimit": {
        // An agent repeats a limit that stands: show it once until the user writes again.
        for (let i = this.work.length - 1; i >= 0; i--) {
          const entry = this.work[i]!;
          if (entry.kind === "prompt") break;
          if (
            entry.kind === "limit" &&
            entry.reached === event.reached &&
            (entry.resetsAt === event.resetsAt || (event.reached && event.resetsAt === 0)) &&
            (event.reached || entry.usedPercent === event.usedPercent)
          ) {
            return null;
          }
        }
        return this.push({
          kind: "limit",
          id,
          reached: event.reached,
          usedPercent: event.usedPercent,
          resetsAt: event.resetsAt,
        });
      }
      case "delegated":
        return this.push({ kind: "delegated", id, thread: event.thread });
      case "usage":
        this.usage = {
          inputTokens: event.inputTokens,
          cachedInputTokens: event.cachedInputTokens,
          outputTokens: event.outputTokens,
        };
        return null;
      case "title":
        this.title = event.text;
        this.touch("title");
        return null;
      case "warning":
        return this.push({ kind: "notice", id, tone: "warning", text: event.text });
      case "turnFinished":
        this.setState(this.pending.length > 0 || this.questions.length > 0 ? "blocked" : "done");
        this.turnDiff = null;
        // A turn's items are its own; the next turn starts afresh.
        this.items.clear();
        if (event.outcome === "interrupted") {
          return this.push({ kind: "notice", id, tone: "info", text: "Interrupted" });
        }
        if (event.outcome === "failed") {
          return this.push({
            kind: "notice",
            id,
            tone: "error",
            text: event.reason || "The turn failed.",
          });
        }
        return null;
      case "exited":
        this.setState("idle");
        this.background = NO_BACKGROUND;
        this.touch("background");
        this.items.clear();
        if (event.code !== null && event.code !== 0) {
          return this.push({
            kind: "notice",
            id,
            tone: "warning",
            text: `The agent exited with code ${event.code}.`,
          });
        }
        return null;
      case "handedOff":
        this.terminal = event.terminal;
        this.touch("terminal");
        return this.push({
          kind: "notice",
          id,
          tone: "info",
          text: event.terminal ? "Opened in a terminal" : "Back from the terminal",
        });
      case "linked":
        this.link = event.link;
        this.touch("link");
        return null;
      case "image":
        return this.push({
          kind: "image",
          id,
          hash: event.hash,
          width: event.width,
          height: event.height,
        });
      case "ready":
      case "unknown":
        return null;
    }
  }

  /**
   * An allowed approval about `item` shows on that tool's row instead of its
   * own: the index of the tool entry it folded into, or null.
   */
  private fold(item: string): number | null {
    const approvalAt = this.approvalItems.get(item);
    const toolAt = this.items.get(`tool\0${item}`);
    if (approvalAt === undefined || toolAt === undefined) return null;
    const approval = this.work[approvalAt];
    if (approval?.kind !== "approval") return null;
    if (approval.answer !== "allow" && approval.answer !== "allowSession") return null;
    this.update(approvalAt, (entry) =>
      entry.kind === "approval" ? { ...entry, folded: true } : entry,
    );
    return this.update(toolAt, (entry) =>
      entry.kind === "tool" ? { ...entry, approval: approval.answer } : entry,
    );
  }

  private push(entry: ThreadEntry): number {
    this.work.push(entry);
    return this.work.length - 1;
  }

  private update(index: number, change: (entry: ThreadEntry) => ThreadEntry): number {
    this.work[index] = change(this.work[index]!);
    return index;
  }

  private item(part: Part, item: string, id: string): number {
    const key = `${part}\0${item}`;
    const known = this.items.get(key);
    if (known !== undefined) return known;
    const index = this.push(blank(part, id, item));
    this.items.set(key, index);
    return index;
  }

  private append(part: Part, item: string, text: string, id: string): number {
    const index = this.item(part, item, id);
    return this.update(index, (entry) => {
      switch (entry.kind) {
        case "reply":
        case "reasoning":
          return { ...entry, text: entry.text + text };
        case "tool":
          return { ...entry, output: entry.output + text };
        default:
          return entry;
      }
    });
  }
}

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function blank(part: Part, id: string, item: string): ThreadEntry {
  switch (part) {
    case "reply":
      return { kind: "reply", id, text: "" };
    case "reasoning":
      return { kind: "reasoning", id, text: "" };
    case "tool":
      return { kind: "tool", id, tool: "other", title: "", output: "", ok: null };
    case "files":
      return { kind: "files", id, changes: [] };
    case "plan":
      return { kind: "plan", id, item, text: "" };
  }
}

/** "opus · high · fast · plan mode": a thread's settings in a few words. */
export function settingsSummary(settings: ThreadSettings): string {
  const parts = [settings.model ?? "the default model"];
  if (settings.effort) parts.push(settings.effort);
  if (settings.fast) parts.push("fast");
  if (settings.plan) parts.push("plan mode");
  return parts.join(" · ");
}

/** What the screen hides from the transcript because a card above the composer shows it. */
export interface OnScreen {
  /** The approval the approval bar shows. */
  approval: string | null;
  /** The questions the question card shows. */
  questions: ReadonlySet<string>;
}

/**
 * The entries the transcript lists: without allowed approvals folded into
 * their tool row, the approval the bar shows, and waiting questions the card
 * shows (each would repeat what is on screen already).
 */
export function screenEntries(
  entries: readonly ThreadEntry[],
  onScreen: OnScreen,
): readonly ThreadEntry[] {
  const kept = entries.filter((entry) => {
    if (entry.kind === "approval") {
      return (
        !entry.folded && !(entry.answer === "waiting" && entry.approval.id === onScreen.approval)
      );
    }
    if (entry.kind === "question") {
      return !(entry.reply === "waiting" && onScreen.questions.has(entry.question.id));
    }
    return true;
  });
  return kept.length === entries.length ? entries : kept;
}

/** The newest plan entry, the one "Carry out the plan" belongs to. */
export function lastPlanId(entries: readonly ThreadEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.kind === "plan") return entries[i]!.id;
  }
  return null;
}

// --- diffs ---------------------------------------------------------------------

/** One line of a unified diff, by how it reads. */
export type DiffLineKind = "added" | "removed" | "hunk" | "file" | "context";

export function diffLine(line: string): DiffLineKind {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) return "file";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "removed";
  return "context";
}

/** A diff's lines, classified; a trailing newline adds no empty line. */
export function diffLines(diff: string): { text: string; kind: DiffLineKind }[] {
  const lines = diff.replace(/\n$/, "").split("\n");
  if (lines.length === 1 && lines[0] === "") return [];
  return lines.map((text) => ({ text, kind: diffLine(text) }));
}

/** Added and removed line counts (file headers excluded). */
export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const { kind } of diffLines(diff)) {
    if (kind === "added") added += 1;
    else if (kind === "removed") removed += 1;
  }
  return { added, removed };
}

/** The last `count` lines of a tool's output (trailing newline ignored), for a running tool. */
export function tailLines(text: string, count: number): string {
  const lines = text.replace(/\n$/, "").split("\n");
  return lines.slice(-count).join("\n");
}
