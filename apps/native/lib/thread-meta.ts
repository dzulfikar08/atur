// Labels and ordering for agent threads, free of React Native for bun tests.

import type { ApprovalAnswer } from "@/lib/thread-transcript";
import type {
  ThreadAccess,
  ThreadAgent,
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

/** Needs-you first, then working, done, idle; the server's order within each. */
export function sortThreads(threads: readonly ThreadSummary[]): ThreadSummary[] {
  return threads
    .map((thread, index) => ({ thread, index }))
    .sort((a, b) => RANK[a.thread.state] - RANK[b.thread.state] || a.index - b.index)
    .map(({ thread }) => thread);
}

/** A thread's title, or a fallback naming its agent. */
export function threadTitle(thread: { title: string; agent: ThreadAgent }): string {
  return thread.title.trim() || `${AGENT_LABEL[thread.agent]} thread`;
}
