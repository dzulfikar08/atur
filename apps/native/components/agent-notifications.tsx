import { useQueryClient } from "@tanstack/react-query";
import * as Notifications from "expo-notifications";
import { usePathname, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";

import {
  isViewingPane,
  isViewingThread,
  parseAgentNotification,
  parseThreadNotification,
} from "@/lib/agent-notification";
import { createResponseHandler } from "@/lib/notification-response";
import { AGENT_CHANNEL_ID, registerThreadApprovalCategory, syncAgentAlerts } from "@/lib/push";
import { threadApi } from "@/lib/thread-api";

/**
 * Headless: wires agent push alerts into the app while signed in. Foreground
 * presentation (suppressed when that pane or thread is already on screen), tap
 * and cold-start routing to the pane or thread, the Allow / Deny buttons of a
 * blocked thread's push, list refresh on arrival, and the start-up token
 * re-registration.
 */
export function AgentNotifications() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const pathname = usePathname();
  // Read from handlers that outlive the render that created them.
  const pathnameRef = useRef(pathname);
  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  useEffect(() => {
    void syncAgentAlerts();
    void registerThreadApprovalCategory().catch(() => {});
  }, []);

  useEffect(() => {
    if (Platform.OS === "web") return;

    const onScreen = (data: unknown): boolean => {
      const agent = parseAgentNotification(data);
      if (agent) return isViewingPane(pathnameRef.current, agent.paneId);
      const thread = parseThreadNotification(data);
      return thread ? isViewingThread(pathnameRef.current, thread.threadId) : false;
    };

    Notifications.setNotificationHandler({
      handleNotification: async (notification) => {
        const visible = !onScreen(notification.request.content.data);
        return {
          shouldShowBanner: visible,
          shouldShowList: visible,
          shouldPlaySound: visible,
          shouldSetBadge: false,
        };
      },
    });

    const open = createResponseHandler({
      pathname: () => pathnameRef.current,
      answer: (threadId, approvalId, decision) => threadApi.answer(threadId, approvalId, decision),
      dismiss: (id) => void Notifications.dismissNotificationAsync(id).catch(() => {}),
      // Say so where the button was pressed; a tap on it opens the thread.
      reportFailure: (thread, message) =>
        void Notifications.scheduleNotificationAsync({
          content: {
            title: "Couldn't send your answer",
            body: message,
            data: {
              type: "thread",
              thread_id: thread.threadId,
              status: "blocked",
              approval_id: thread.approvalId,
            },
          },
          trigger: Platform.OS === "android" ? { channelId: AGENT_CHANNEL_ID } : null,
        }).catch(() => {}),
      openThread: (threadId, approval) =>
        router.push({
          pathname: "/thread/[threadId]",
          params: approval ? { threadId, approval } : { threadId },
        }),
      openPane: (paneId) => router.push({ pathname: "/pane/[paneId]", params: { paneId } }),
      refresh: (list) => void queryClient.invalidateQueries({ queryKey: [list] }),
    });

    // Deferred a tick so the navigator has mounted before a cold-start push.
    const coldStart = setTimeout(() => {
      const initial = Notifications.getLastNotificationResponse();
      if (!initial) return;
      void open(initial);
      Notifications.clearLastNotificationResponse();
    }, 0);
    const tapped = Notifications.addNotificationResponseReceivedListener((response) => {
      void open(response);
    });
    const received = Notifications.addNotificationReceivedListener((notification) => {
      const data = notification.request.content.data;
      if (parseAgentNotification(data)) {
        void queryClient.invalidateQueries({ queryKey: ["panes"] });
      }
      if (parseThreadNotification(data)) {
        void queryClient.invalidateQueries({ queryKey: ["threads"] });
      }
    });

    return () => {
      clearTimeout(coldStart);
      tapped.remove();
      received.remove();
      Notifications.setNotificationHandler(null);
    };
  }, [queryClient, router]);

  return null;
}
