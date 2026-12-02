// A thread's records as the entries its screen shows: prompts, replies,
// reasoning, tool calls, file changes, diffs, approvals and notices. A port of
// the desktop app's reducer (atur-terminal crates/muxy-app/src/views/thread/
// transcript.rs), plus what the phone needs on top: older pages prepended,
// `restart` from the stream, and stable entry ids for the list.

import type {
  ThreadApproval,
  ThreadDecision,
  ThreadEvent,
  ThreadFileChange,
  ThreadLink,
  ThreadRecord,
  ThreadState,
  ThreadToolKind,
  ThreadUsage,
} from "@/lib/thread-wire";

/** How an approval ended: still waiting, the decision, or withdrawn (turn ended first). */
export type ApprovalAnswer = "waiting" | "withdrawn" | ThreadDecision;
export type NoticeTone = "info" | "warning" | "error";

/** `id` is the seq of the record that created the entry: stable across pages and reloads. */
export type ThreadEntry =
  | { kind: "prompt"; id: string; text: string }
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
    }
  | { kind: "files"; id: string; changes: ThreadFileChange[] }
  /** The diff of a turn's changes, the latest one the agent reported. */
  | { kind: "diff"; id: string; diff: string }
  | { kind: "approval"; id: string; approval: ThreadApproval; answer: ApprovalAnswer }
  | { kind: "notice"; id: string; tone: NoticeTone; text: string }
  /** An image of a tool call or message; `hash` names it on the thread's image route. */
  | { kind: "image"; id: string; hash: string; width: number; height: number };

type Part = "reply" | "reasoning" | "tool" | "files";

/** What the stream's `opened` frame says about the thread right now. */
export interface ThreadSnapshot {
  state: ThreadState;
  title: string;
  pending: readonly ThreadApproval[];
  terminal?: string | null;
  link?: ThreadLink | null;
}

/**
 * The entries of a thread, built from its records in seq order. Mutable like
 * the Rust original, but every change replaces the `entries` array and the
 * changed entry objects, so React sees new references exactly where things
 * changed (memoized rows of untouched entries don't re-render).
 */
export class ThreadTranscript {
  entries: readonly ThreadEntry[] = [];
  /** The approvals waiting for an answer, oldest first. */
  pending: readonly ThreadApproval[] = [];
  /** The agent's state as far as the records (and the last snapshot) tell. */
  state: ThreadState | null = null;
  title: string | null = null;
  usage: ThreadUsage | null = null;
  /** The terminal session the conversation is in (ATUR-10); prompts wait until it comes back. */
  terminal: string | null = null;
  /** The issue the thread works on (ATUR-11). */
  link: ThreadLink | null = null;
  /** Bumped on every change, including state/title/usage that leave entries alone. */
  version = 0;

  /** Every record applied, in seq order; kept so pages and restarts can rebuild. */
  private records: ThreadRecord[] = [];
  private work: ThreadEntry[] = [];
  private items = new Map<string, number>();
  private turnDiff: number | null = null;
  private approvals = new Map<string, number>();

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
    this.work = this.entries.slice();
    const before = this.version;
    let first = this.work.length;
    for (const record of records) {
      if (record.seq <= this.lastSeq) continue;
      this.records.push(record);
      this.version += 1;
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
    // The live state is newer than anything a page holds: keep it.
    const live = {
      pending: this.pending,
      state: this.state,
      title: this.title,
      usage: this.usage,
      terminal: this.terminal,
      link: this.link,
    };
    this.rebuild([...unique, ...this.records]);
    Object.assign(this, live);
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
    this.pending = snapshot.pending.slice();
    this.state = snapshot.state;
    if (snapshot.title) this.title = snapshot.title;
    if (snapshot.terminal !== undefined) this.terminal = snapshot.terminal;
    if (snapshot.link !== undefined) this.link = snapshot.link;
    this.version += 1;
  }

  /** Index of the approval's entry, or -1. */
  approvalIndex(id: string): number {
    return this.approvals.get(id) ?? -1;
  }

  /** Forget everything (a different thread). */
  clear(): void {
    this.rebuild([]);
  }

  private rebuild(records: ThreadRecord[]): void {
    this.entries = [];
    this.work = [];
    this.pending = [];
    this.state = null;
    this.title = null;
    this.usage = null;
    this.terminal = null;
    this.link = null;
    this.records = [];
    this.items.clear();
    this.turnDiff = null;
    this.approvals.clear();
    this.apply(records);
    this.version += 1;
  }

  /** The entry index the event changed or added. */
  private event(event: ThreadEvent, id: string): number | null {
    switch (event.kind) {
      case "prompt":
        return this.push({ kind: "prompt", id, text: event.text });
      case "turnStarted":
        this.turnDiff = null;
        this.state = "working";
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
        const index = this.item("tool", event.item, id);
        return this.update(index, (entry) =>
          entry.kind === "tool" ? { ...entry, tool: event.tool, title: event.title } : entry,
        );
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
        this.state = "blocked";
        if (!this.pending.some((known) => known.id === approval.id)) {
          this.pending = [...this.pending, approval];
        }
        const index = this.push({ kind: "approval", id, approval, answer: "waiting" });
        this.approvals.set(approval.id, index);
        return index;
      }
      case "approvalResolved": {
        this.pending = this.pending.filter((approval) => approval.id !== event.id);
        if (this.pending.length === 0 && this.state === "blocked") this.state = "working";
        const index = this.approvals.get(event.id);
        if (index === undefined) return null;
        return this.update(index, (entry) =>
          entry.kind === "approval" ? { ...entry, answer: event.decision ?? "withdrawn" } : entry,
        );
      }
      case "usage":
        this.usage = {
          inputTokens: event.inputTokens,
          cachedInputTokens: event.cachedInputTokens,
          outputTokens: event.outputTokens,
        };
        return null;
      case "title":
        this.title = event.text;
        return null;
      case "warning":
        return this.push({ kind: "notice", id, tone: "warning", text: event.text });
      case "turnFinished":
        this.state = "done";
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
        this.state = "idle";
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
        return this.push({
          kind: "notice",
          id,
          tone: "info",
          text: event.terminal ? "Opened in a terminal" : "Back from the terminal",
        });
      case "linked":
        this.link = event.link;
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
    const index = this.push(blank(part, id));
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

function blank(part: Part, id: string): ThreadEntry {
  switch (part) {
    case "reply":
      return { kind: "reply", id, text: "" };
    case "reasoning":
      return { kind: "reasoning", id, text: "" };
    case "tool":
      return { kind: "tool", id, tool: "other", title: "", output: "", ok: null };
    case "files":
      return { kind: "files", id, changes: [] };
  }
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
