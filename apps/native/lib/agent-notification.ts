export type AgentNotification = { paneId: string; status: "done" | "blocked" };

/** A thread push (ATUR-9): `approvalId` is set when the thread waits on an approval. */
export type ThreadNotification = {
  threadId: string;
  status: "done" | "blocked";
  approvalId: string | null;
};

/** Category the Worker sets on blocked-thread pushes; its actions answer the approval. */
export const THREAD_APPROVAL_CATEGORY = "thread-approval";
export const THREAD_ACTION_ALLOW = "allow";
export const THREAD_ACTION_DENY = "deny";

/** Parses a push `data` payload; null when it isn't an agent alert. */
export function parseAgentNotification(data: unknown): AgentNotification | null {
  if (typeof data !== "object" || data === null) return null;
  const { type, pane_id: paneId, status } = data as Record<string, unknown>;
  if (type !== "agent" || typeof paneId !== "string" || paneId === "") return null;
  if (status !== "done" && status !== "blocked") return null;
  return { paneId, status };
}

/** Parses a push `data` payload; null when it isn't a thread alert. */
export function parseThreadNotification(data: unknown): ThreadNotification | null {
  if (typeof data !== "object" || data === null) return null;
  const {
    type,
    thread_id: threadId,
    status,
    approval_id: approvalId,
  } = data as Record<string, unknown>;
  if (type !== "thread" || typeof threadId !== "string" || threadId === "") return null;
  if (status !== "done" && status !== "blocked") return null;
  return {
    threadId,
    status,
    approvalId: typeof approvalId === "string" && approvalId !== "" ? approvalId : null,
  };
}

/**
 * The thread action a notification button stands for: "allow" / "deny" on a
 * thread push that names its approval; null for a plain tap or anything else.
 */
export function threadActionDecision(
  actionIdentifier: string,
  thread: ThreadNotification | null,
): "allow" | "deny" | null {
  if (!thread?.approvalId) return null;
  if (actionIdentifier === THREAD_ACTION_ALLOW) return "allow";
  if (actionIdentifier === THREAD_ACTION_DENY) return "deny";
  return null;
}

/** True when `pathname` is `/<route>/<id>` (ids like "wR:p2" may arrive URL-encoded). */
function isViewing(route: string, pathname: string, id: string): boolean {
  const prefix = `/${route}/`;
  if (!pathname.startsWith(prefix)) return false;
  const segment = pathname.slice(prefix.length).split(/[/?#]/)[0] ?? "";
  if (segment === id) return true;
  try {
    return decodeURIComponent(segment) === id;
  } catch {
    return false;
  }
}

/** True when `pathname` is the screen for `paneId`. */
export function isViewingPane(pathname: string, paneId: string): boolean {
  return isViewing("pane", pathname, paneId);
}

/** True when `pathname` is the screen for `threadId`. */
export function isViewingThread(pathname: string, threadId: string): boolean {
  return isViewing("thread", pathname, threadId);
}
