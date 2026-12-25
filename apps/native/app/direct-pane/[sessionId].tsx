import "@/unistyles";
import { useQueryClient } from "@tanstack/react-query";
import { Redirect, useLocalSearchParams } from "expo-router";

import { PaneScreen } from "@/components/terminal/pane-screen";
import { directPaneId } from "@/lib/direct/transport-choice";
import { threadSessionOf, type ThreadList } from "@/lib/thread-api";

/**
 * A terminal on the paired computer. Needs no account: it is outside the signed-in screens. An
 * agent thread's session (opened from an older list, say) goes to its thread screen when the
 * account's thread list knows it; else the computer refuses it and the pane says so.
 */
export default function DirectPaneRoute() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>();
  const qc = useQueryClient();
  if (!sessionId) return null;
  const thread = qc
    .getQueryData<ThreadList>(["threads"])
    ?.threads.find((t) => threadSessionOf(t.id) === sessionId);
  if (thread) {
    return <Redirect href={{ pathname: "/thread/[threadId]", params: { threadId: thread.id } }} />;
  }
  return <PaneScreen paneId={directPaneId(sessionId)} />;
}
