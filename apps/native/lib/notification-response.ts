// What a tapped agent or thread notification does, free of expo modules so
// bun can test it; components/agent-notifications.tsx supplies the effects.

import {
  isViewingPane,
  isViewingThread,
  parseAgentNotification,
  parseThreadNotification,
  threadActionDecision,
  type ThreadNotification,
} from "@/lib/agent-notification";

/** The part of expo-notifications' NotificationResponse this reads. */
export interface ResponseLike {
  actionIdentifier: string;
  notification: { request: { identifier: string; content: { data?: unknown } } };
}

export interface ResponseEffects {
  /** The screen on show now. */
  pathname: () => string;
  answer: (threadId: string, approvalId: string, decision: "allow" | "deny") => Promise<unknown>;
  dismiss: (identifier: string) => void;
  /** The answer from a notification button failed: tell the user where they pressed it. */
  reportFailure: (thread: ThreadNotification, message: string) => void;
  openThread: (threadId: string, approvalId: string | null) => void;
  openPane: (paneId: string) => void;
  refresh: (list: "threads" | "panes") => void;
}

/**
 * A handler for notification responses. One response can surface twice (the
 * cold-start lookup and the listener): the second is ignored, so an approval
 * is never answered twice. Resolves once any answer has been sent or failed.
 */
export function createResponseHandler(
  effects: ResponseEffects,
): (response: ResponseLike) => Promise<void> {
  const handled = new Set<string>();
  return async (response) => {
    const { identifier, content } = response.notification.request;
    const key = `${identifier}\0${response.actionIdentifier}`;
    if (handled.has(key)) return;
    handled.add(key);

    const thread = parseThreadNotification(content.data);
    if (thread) {
      const decision = threadActionDecision(response.actionIdentifier, thread);
      if (decision && thread.approvalId) {
        effects.dismiss(identifier);
        try {
          await effects.answer(thread.threadId, thread.approvalId, decision);
          effects.refresh("threads");
        } catch (error) {
          effects.reportFailure(
            thread,
            error instanceof Error ? error.message : "Open the thread to answer.",
          );
        }
        return;
      }
      effects.refresh("threads");
      if (!isViewingThread(effects.pathname(), thread.threadId)) {
        effects.openThread(thread.threadId, thread.approvalId);
      }
      return;
    }

    const agent = parseAgentNotification(content.data);
    if (!agent) return;
    effects.refresh("panes");
    if (!isViewingPane(effects.pathname(), agent.paneId)) effects.openPane(agent.paneId);
  };
}
