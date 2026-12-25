// Labels and ordering for agent threads, free of React Native for bun tests.

import type { ApprovalAnswer, QuestionReply } from "@/lib/thread-transcript";
import type {
  HeldReason,
  PromptFrom,
  QuestionAnswer,
  ThreadAccess,
  ThreadAgent,
  ThreadCheckpoint,
  ThreadHeld,
  ThreadModel,
  ThreadQuestion,
  ThreadQuestionRequest,
  ThreadState,
  ThreadSummary,
  ThreadToolKind,
} from "@/lib/thread-wire";

export const AGENT_LABEL: Record<ThreadAgent, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  zai: "Z.ai",
  other: "Agent",
};

export const STATE_LABEL: Record<ThreadState, string> = {
  blocked: "Needs you",
  working: "Working",
  done: "Done",
  idle: "Idle",
};

export const ACCESS_OPTIONS: { value: ThreadAccess; label: string; hint: string }[] = [
  { value: "ask", label: "Ask first", hint: "Asks before editing files or running commands." },
  {
    value: "edits",
    label: "Edit files",
    hint: "Edits files in the project; asks before commands.",
  },
  { value: "full", label: "Full access", hint: "Edits and runs anything without asking." },
];

/** Ionicons name per tool kind. */
export function threadToolIcon(tool: ThreadToolKind): string {
  switch (tool) {
    case "command":
      return "terminal-outline";
    case "edit":
      return "create-outline";
    case "read":
      return "document-text-outline";
    case "search":
      return "search-outline";
    case "fetch":
      return "globe-outline";
    case "mcp":
      return "extension-puzzle-outline";
    default:
      return "construct-outline";
  }
}

export const ANSWER_LABEL: Record<ApprovalAnswer, string> = {
  waiting: "Waiting for you",
  withdrawn: "Withdrawn",
  allow: "Allowed",
  allowSession: "Allowed for this thread",
  deny: "Denied",
  denyStop: "Denied and stopped",
};

/** Stop makes sense while the agent works or waits on an approval. */
export function canStop(state: ThreadState | null | undefined): boolean {
  return state === "working" || state === "blocked";
}

const RANK: Record<ThreadState, number> = { blocked: 0, working: 1, done: 2, idle: 3 };

/** A finished thread with background tasks still works. */
function rank(thread: ThreadSummary): number {
  return thread.background > 0 && (thread.state === "done" || thread.state === "idle")
    ? RANK.working
    : RANK[thread.state];
}

/** Needs-you first, then working (background tasks count), done, idle; the server's order within each. */
export function sortThreads(threads: readonly ThreadSummary[]): ThreadSummary[] {
  return threads
    .map((thread, index) => ({ thread, index }))
    .sort((a, b) => rank(a.thread) - rank(b.thread) || a.index - b.index)
    .map(({ thread }) => thread);
}

/** A thread's title, or a fallback naming its agent. */
export function threadTitle(thread: { title: string; agent: ThreadAgent }): string {
  return thread.title.trim() || `${AGENT_LABEL[thread.agent]} thread`;
}

/**
 * The status a thread shows: with background tasks running, a finished or
 * idle thread is not done yet ("2 running in the background").
 */
export function threadStatusLabel(state: ThreadState, background: number): string {
  if (background > 0 && (state === "done" || state === "idle")) {
    return `${background} running in the background`;
  }
  return STATE_LABEL[state];
}

/** A turn runs (the agent works or waits on the user mid-turn): new prompts wait in the queue. */
export function turnRunning(state: ThreadState | null | undefined): boolean {
  return state === "working" || state === "blocked";
}

/**
 * Whether "Go back to here" is offered on a prompt: its checkpoint allows it,
 * and the agent neither works nor has prompts waiting (the server refuses then).
 */
export function canRewind(
  state: ThreadState | null | undefined,
  checkpoint: ThreadCheckpoint | null,
  queued: number,
): boolean {
  return checkpoint?.rewind === true && !turnRunning(state) && queued === 0;
}

export const HELD_TEXT: Record<HeldReason, string> = {
  stopped: "You stopped this thread.",
  turns: "Other threads started several turns here since your last message.",
  serverDied: "Atur Terminal stopped unexpectedly while this thread worked.",
  other: "This thread is on hold.",
};

/** The held banner: why, and what waits. */
export function heldText(held: ThreadHeld): string {
  const waiting =
    held.waiting === 1
      ? "1 message from other threads waits for you."
      : held.waiting > 1
        ? `${held.waiting} messages from other threads wait for you.`
        : "";
  return [HELD_TEXT[held.reason], waiting].filter(Boolean).join(" ");
}

/** "14:05", or "Mon 14:05" when not today; local time. */
export function clockTime(unixSeconds: number, now: Date = new Date()): string {
  const at = new Date(unixSeconds * 1000);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (at.toDateString() === now.toDateString()) return time;
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getDay()]!;
  const sameWeek = Math.abs(at.getTime() - now.getTime()) < 6 * 86_400_000;
  return sameWeek ? `${day} ${time}` : `${at.getDate()}/${at.getMonth() + 1} ${time}`;
}

/** A usage-limit notice: reached (and when it resets) or how much is used. */
export function usageLimitText(
  limit: { reached: boolean; usedPercent: number; resetsAt: number },
  now: Date = new Date(),
): string {
  const resets = limit.resetsAt > 0 ? ` It resets at ${clockTime(limit.resetsAt, now)}.` : "";
  if (limit.reached) return `The agent reached its usage limit.${resets}`;
  return `The agent has used ${Math.round(limit.usedPercent)}% of its usage limit.${resets}`;
}

/** Who sent a prompt the user didn't type; null for the user's own. */
export function promptFromLabel(from: PromptFrom | undefined): string | null {
  if (!from) return null;
  const title = from.threads.map((t) => t.title.trim()).find(Boolean);
  switch (from.origin) {
    case "pullRequest":
      return "From a pull request";
    case "report":
      return title ? `Report from ${title}` : "Report from another thread";
    case "task":
      return title ? `Task from ${title}` : "Task from another thread";
    default:
      return title ? `From ${title}` : "From another thread";
  }
}

/**
 * The model picks of the new-thread form: "Default" (no model) first, then
 * the agent's models with its default one marked.
 */
export function modelChoices(
  models: readonly ThreadModel[],
): { id: string | null; label: string }[] {
  return [
    { id: null, label: "Default" },
    ...models.map((m) => ({ id: m.id, label: m.default ? `${m.name} (default)` : m.name })),
  ];
}

/**
 * The text of a failed thread action. A bridge or Terminal too old for it
 * answers 501; its message says so, and a bare one gets ours.
 */
export function actionErrorText(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as { status?: unknown }).status;
  if (status === 501 && (!error.message || error.message.startsWith("Request failed"))) {
    return "Your computer can't do this yet. Update Atur Terminal and the Atur bridge there.";
  }
  return error.message || undefined;
}

// --- questions ---------------------------------------------------------------------

/** What the user picked and typed for one question. */
export interface QuestionDraft {
  selected: readonly string[];
  text: string;
}

export const EMPTY_DRAFT: QuestionDraft = { selected: [], text: "" };

/** A free-text field shows when the question allows text or offers no options. */
export function takesText(question: ThreadQuestion): boolean {
  return question.allowText || question.options.length === 0;
}

/** Picks an option: single choice replaces, multiple choice toggles. */
export function pickOption(
  question: ThreadQuestion,
  draft: QuestionDraft,
  label: string,
): QuestionDraft {
  if (!question.multiSelect) {
    return { ...draft, selected: draft.selected[0] === label ? [] : [label] };
  }
  const selected = draft.selected.includes(label)
    ? draft.selected.filter((l) => l !== label)
    : [...draft.selected, label];
  return { ...draft, selected };
}

/** Answered when an option is picked or (where text goes) something typed. */
export function draftAnswered(question: ThreadQuestion, draft: QuestionDraft | undefined): boolean {
  if (!draft) return false;
  return draft.selected.length > 0 || (takesText(question) && draft.text.trim() !== "");
}

/** The answers to send, one per question in order; null until every question is answered. */
export function questionAnswers(
  request: ThreadQuestionRequest,
  drafts: readonly (QuestionDraft | undefined)[],
): QuestionAnswer[] | null {
  const answers: QuestionAnswer[] = [];
  for (const [i, question] of request.questions.entries()) {
    const draft = drafts[i];
    if (!draftAnswered(question, draft)) return null;
    const text = takesText(question) ? draft!.text.trim() : "";
    answers.push({ selected: [...draft!.selected], ...(text ? { text } : {}) });
  }
  return answers;
}

export const QUESTION_REPLY_LABEL: Record<QuestionReply, string> = {
  waiting: "Waiting for you",
  answered: "Answered",
  skipped: "Skipped",
};
