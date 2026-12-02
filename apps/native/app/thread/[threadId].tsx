import "@/unistyles";
import { useLocalSearchParams } from "expo-router";

import { ThreadScreen } from "@/components/thread/thread-screen";

export default function ThreadRoute() {
  const { threadId, approval } = useLocalSearchParams<{ threadId: string; approval?: string }>();
  return threadId ? <ThreadScreen key={threadId} threadId={threadId} approval={approval} /> : null;
}
