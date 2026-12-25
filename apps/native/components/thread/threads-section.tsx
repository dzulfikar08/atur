import "@/unistyles";
import { useQuery } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { useEffect, useRef } from "react";
import { Pressable, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { openThread, useThreadCreate } from "@/components/thread/thread-create";
import { ListGroup, Mono, SectionTitle, Text } from "@/components/ui";
import { threadApi, type ThreadSummary } from "@/lib/thread-api";
import { AGENT_LABEL, sortThreads, threadStatusLabel, threadTitle } from "@/lib/thread-meta";

function ThreadRow({ thread }: { thread: ThreadSummary }) {
  const { theme } = useUnistyles();
  // Background tasks keep a finished thread at work.
  const background = thread.background > 0 && (thread.state === "done" || thread.state === "idle");
  const color = background
    ? theme.colors.started
    : {
        blocked: theme.colors.urgent,
        working: theme.colors.started,
        done: theme.colors.completed,
        idle: theme.colors.cancelled,
      }[thread.state];
  const status = threadStatusLabel(thread.state, thread.background);
  const title = threadTitle(thread);
  const detail = [AGENT_LABEL[thread.agent], thread.projectName].filter(Boolean).join(" · ");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open thread ${title}, ${detail}, ${status}`}
      onPress={() => openThread(thread.id)}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={[styles.dot, { backgroundColor: color }]} />
      <View style={styles.body}>
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        <Mono numberOfLines={1}>{detail}</Mono>
      </View>
      <Text
        style={[styles.status, (background || thread.state !== "idle") && { color }]}
        numberOfLines={1}
      >
        {status}
      </Text>
    </Pressable>
  );
}

/**
 * The Panes tab's Threads section: agent threads on the user's machines
 * (GET /api/threads) with a "New" action. Renders nothing while no machine
 * runs threads and none exist, and nothing on error (an older server has no
 * thread endpoints; the panes below own the error UI).
 */
export function ThreadsSection() {
  const { theme } = useUnistyles();
  const focused = useIsFocused();
  const list = useQuery({
    queryKey: ["threads"],
    queryFn: threadApi.list,
    // Each poll asks every machine for its threads and projects: keep it slow. Opening the tab,
    // pulling to refresh (panes.tsx) and a thread push (agent-notifications.tsx) refresh it too.
    refetchInterval: focused ? 20_000 : false,
    retry: 1,
  });
  const { refetch } = list;
  const wasFocused = useRef(focused);
  useEffect(() => {
    // Coming back to the tab; the first mount fetches on its own.
    if (focused && !wasFocused.current) void refetch();
    wasFocused.current = focused;
  }, [focused, refetch]);
  const machines = list.data?.machines ?? [];
  const create = useThreadCreate(machines);
  const threads = list.data ? sortThreads(list.data.threads) : [];
  const canCreate = machines.some((m) => m.supported);
  if (!list.data || (threads.length === 0 && !canCreate)) return null;

  return (
    <>
      <SectionTitle
        title="Threads"
        right={
          canCreate ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="New thread"
              hitSlop={8}
              onPress={create.open}
              style={({ pressed }) => [styles.newButton, pressed && styles.pressed]}
            >
              <Text style={[styles.newLabel, { color: theme.colors.foreground }]}>New</Text>
            </Pressable>
          ) : null
        }
      />
      {threads.length === 0 ? (
        <Text style={styles.empty}>
          No threads yet. Start one to have an agent work on a project while you're away.
        </Text>
      ) : (
        <ListGroup>
          {threads.map((thread) => (
            <ThreadRow key={thread.id} thread={thread} />
          ))}
        </ListGroup>
      )}
      {create.sheet}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.md,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.md,
  },
  pressed: { backgroundColor: theme.colors.surfaceHover },
  dot: { width: 10, height: 10, borderRadius: 5 },
  body: { flex: 1, gap: 2 },
  title: { fontSize: theme.fontSize.base, fontFamily: theme.fonts.bold },
  status: {
    maxWidth: "45%",
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.mono,
    color: theme.colors.mutedForeground,
  },
  empty: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  newButton: {
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 2,
    borderRadius: theme.radius.sm,
  },
  newLabel: { fontSize: theme.fontSize.sm, fontFamily: theme.fonts.medium },
}));
