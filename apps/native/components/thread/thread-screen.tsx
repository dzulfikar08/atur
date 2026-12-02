import "@/unistyles";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import { router, Stack } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { KeyboardFrame } from "@/components/keyboard-frame";
import { ApprovalBar } from "@/components/thread/approval-bar";
import { ThreadComposer } from "@/components/thread/thread-composer";
import { ThreadEntryRow } from "@/components/thread/thread-entries";
import { EmptyState, Text } from "@/components/ui";
import { issueRouteOf, threadApi, type ThreadDecision, type ThreadLink } from "@/lib/thread-api";
import { AGENT_LABEL, canStop, STATE_LABEL, threadTitle } from "@/lib/thread-meta";
import { useThreadStream, type ThreadStreamStatus } from "@/lib/thread-stream";
import type { ThreadEntry } from "@/lib/thread-transcript";

const STATUS_LABEL: Record<ThreadStreamStatus, string> = {
  connecting: "Connecting",
  connected: "Live",
  reconnecting: "Reconnecting",
  unreachable: "Unreachable",
  closed: "Ended",
};

/** History pages fetched looking for a notification's approval before giving up. */
const MAX_SEEK_PAGES = 3;

/**
 * One agent thread (`/thread/<id>`): the conversation live from the stream,
 * the approval bar while the agent waits, and the composer. `approval` (from a
 * push) scrolls to that approval and outlines it.
 */
export function ThreadScreen({ threadId, approval }: { threadId: string; approval?: string }) {
  const insets = useSafeAreaInsets();
  const { theme } = useUnistyles();
  const qc = useQueryClient();
  const stream = useThreadStream(threadId);
  // The list row this thread came from: a title and agent before the stream opens.
  const list = useQuery({ queryKey: ["threads"], queryFn: threadApi.list, enabled: false });
  const summary = list.data?.threads.find((t) => t.id === threadId);
  const agent = stream.info?.agent ?? summary?.agent ?? "other";
  const title = threadTitle({ title: stream.title ?? summary?.title ?? "", agent });
  const state = stream.state ?? summary?.state ?? null;

  // Approvals answered here hide at once; the stream's approvalResolved confirms them.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const waiting = stream.pending.filter((a) => !answered.has(a.id));
  const shown = waiting.find((a) => a.id === approval) ?? waiting[0];

  const answer = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: ThreadDecision }) =>
      threadApi.answer(threadId, id, decision),
    onSuccess: (_, { id }) => {
      setAnswered((prev) => new Set(prev).add(id));
      void qc.invalidateQueries({ queryKey: ["threads"] });
    },
    onError: (error) =>
      Alert.alert("Couldn't send the answer", error instanceof Error ? error.message : undefined),
  });

  const stop = useMutation({
    mutationFn: () => threadApi.interrupt(threadId),
    onError: (error) =>
      Alert.alert("Couldn't stop the agent", error instanceof Error ? error.message : undefined),
  });

  const { status, retry } = stream;
  const sendPrompt = useCallback(
    async (text: string) => {
      await threadApi.prompt(threadId, text);
      void qc.invalidateQueries({ queryKey: ["threads"] });
      // A thread whose stream ended picks up again with the new turn.
      if (status === "closed" || status === "unreachable") retry();
    },
    [threadId, qc, status, retry],
  );

  // Newest at the bottom: an inverted list, so older pages extend the top.
  const rows = useMemo(() => stream.entries.slice().reverse(), [stream.entries]);
  const { approvalIndex, entries } = stream;
  const highlightId = useMemo(() => {
    if (!approval) return null;
    const index = approvalIndex(approval);
    return index >= 0 ? (entries[index]?.id ?? null) : null;
  }, [approval, approvalIndex, entries]);
  const renderItem = useCallback(
    ({ item }: { item: ThreadEntry }) => (
      <ThreadEntryRow entry={item} threadId={threadId} highlight={item.id === highlightId} />
    ),
    [highlightId, threadId],
  );

  // A notification's approval: scroll to it once, paging back a little if it is older.
  const listRef = useRef<FlatList<ThreadEntry>>(null);
  const sought = useRef<string | null>(null);
  const seekPages = useRef(0);
  const { loadOlder, moreBefore, loadingOlder } = stream;
  const opened = stream.info !== null;
  useEffect(() => {
    if (!approval || !opened || sought.current === approval) return;
    const at = rows.findIndex((row) => row.id === highlightId);
    if (highlightId && at >= 0) {
      sought.current = approval;
      // After layout, so the list knows the rows above it.
      setTimeout(
        () => listRef.current?.scrollToIndex({ index: at, viewPosition: 0.5, animated: true }),
        250,
      );
      return;
    }
    if (moreBefore && !loadingOlder && seekPages.current < MAX_SEEK_PAGES) {
      seekPages.current += 1;
      loadOlder();
    }
  }, [approval, opened, rows, highlightId, moreBefore, loadingOlder, loadOlder]);

  const gone = status === "unreachable";
  const statusDot =
    status === "connected"
      ? styles.dotLive
      : gone
        ? styles.dotBad
        : status === "closed"
          ? styles.dotIdle
          : styles.dotWait;

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <Stack.Screen
        options={{
          headerBackTitle: "Panes",
          headerTitle: () => (
            <View style={styles.titleBlock} accessibilityRole="header">
              <View style={styles.titleRow}>
                <View style={[styles.dot, statusDot]} accessibilityLabel={STATUS_LABEL[status]} />
                <Text style={styles.title} numberOfLines={1}>
                  {title}
                </Text>
              </View>
              <Text style={styles.subtitle} numberOfLines={1}>
                {[AGENT_LABEL[agent], state ? STATE_LABEL[state] : null, summary?.projectName]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ),
          headerRight: () =>
            canStop(state) ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Stop the agent"
                disabled={stop.isPending}
                onPress={() => stop.mutate()}
                hitSlop={8}
                style={({ pressed }) => [styles.stop, pressed && styles.pressed]}
              >
                {stop.isPending ? (
                  <ActivityIndicator size="small" color={theme.colors.destructive} />
                ) : (
                  <Text style={styles.stopLabel}>Stop</Text>
                )}
              </Pressable>
            ) : null,
        }}
      />
      <KeyboardFrame variant="fill">
        {stream.link ? <IssueLinkBar link={stream.link} /> : null}
        {stream.terminal ? (
          <View style={styles.banner} accessibilityRole="summary">
            <Ionicons name="terminal-outline" size={16} color={theme.colors.foreground} />
            <Text style={styles.bannerText}>
              Open in a terminal on your computer. Prompts wait until the conversation is back in
              this thread.
            </Text>
          </View>
        ) : null}
        <StatusLine stream={stream} />
        {gone && rows.length === 0 ? (
          <View style={styles.flex}>
            <EmptyState
              icon="cloud-offline-outline"
              title="Thread unavailable"
              body={stream.error ?? "Gave up after several attempts. Your computer may be offline."}
              action={{ label: "Retry", onPress: retry }}
            />
          </View>
        ) : rows.length === 0 ? (
          <View style={[styles.flex, styles.center]}>
            {opened ? (
              <Text style={styles.muted}>Nothing here yet.</Text>
            ) : (
              <ActivityIndicator color={theme.colors.mutedForeground} />
            )}
          </View>
        ) : (
          <FlatList
            ref={listRef}
            inverted
            data={rows}
            keyExtractor={(entry) => entry.id}
            renderItem={renderItem}
            contentContainerStyle={styles.list}
            keyboardShouldPersistTaps="handled"
            initialNumToRender={16}
            maxToRenderPerBatch={12}
            windowSize={9}
            onScrollToIndexFailed={({ index, averageItemLength }) => {
              listRef.current?.scrollToOffset({ offset: index * averageItemLength });
              setTimeout(() => listRef.current?.scrollToIndex({ index, viewPosition: 0.5 }), 200);
            }}
            ListFooterComponent={
              <View style={styles.edge}>
                {stream.moreBefore ? (
                  stream.loadingOlder ? (
                    <ActivityIndicator size="small" />
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      onPress={stream.loadOlder}
                      style={({ pressed }) => [styles.earlier, pressed && styles.pressed]}
                    >
                      <Text style={styles.earlierLabel}>Show earlier</Text>
                    </Pressable>
                  )
                ) : (
                  <Text style={styles.muted}>Start of thread</Text>
                )}
                {stream.olderError ? (
                  <Text style={styles.errorText}>{stream.olderError}</Text>
                ) : null}
              </View>
            }
          />
        )}
        {shown ? (
          <ApprovalBar
            approval={shown}
            waiting={waiting.length}
            busy={answer.isPending}
            onAnswer={(decision) => answer.mutate({ id: shown.id, decision })}
          />
        ) : null}
        <ThreadComposer
          onSend={sendPrompt}
          disabled={stream.terminal !== null}
          placeholder={stream.terminal !== null ? "Open in a terminal" : undefined}
        />
      </KeyboardFrame>
    </View>
  );
}

/** Opens a thread's issue: the app's issue screen for an Atur issue URL, else the browser. */
export function openThreadLink(link: ThreadLink): void {
  const route = issueRouteOf(link.url);
  if (route) router.push({ pathname: "/issue/[slug]/[projectId]/[issueId]", params: route });
  else void WebBrowser.openBrowserAsync(link.url);
}

/** The issue the thread works on (ATUR-11): its key and title; tapping opens it. */
function IssueLinkBar({ link }: { link: ThreadLink }) {
  const { theme } = useUnistyles();
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Issue ${link.label}: ${link.title}`}
      onPress={() => openThreadLink(link)}
      style={({ pressed }) => [styles.linkBar, pressed && styles.pressed]}
    >
      <Ionicons name="link-outline" size={14} color={theme.colors.mutedForeground} />
      <Text style={styles.linkLabel}>{link.label}</Text>
      <Text style={styles.linkTitle} numberOfLines={1}>
        {link.title}
      </Text>
      <Ionicons name="chevron-forward" size={14} color={theme.colors.mutedForeground} />
    </Pressable>
  );
}

function StatusLine({ stream }: { stream: ReturnType<typeof useThreadStream> }) {
  const { status, error, closedReason, retry } = stream;
  if (status === "reconnecting") return <Text style={styles.statusLine}>Reconnecting…</Text>;
  if (status === "closed") {
    return (
      <Pressable accessibilityRole="button" onPress={retry}>
        <Text style={styles.statusLine}>
          {closedReason ? `Stream ended: ${closedReason}.` : "Stream ended."} Tap to reconnect.
        </Text>
      </Pressable>
    );
  }
  if (status === "unreachable") {
    return (
      <Pressable accessibilityRole="button" onPress={retry}>
        <Text style={[styles.statusLine, styles.errorLine]}>
          Can't reach the thread{error ? `: ${error}` : ""}. Tap to retry.
        </Text>
      </Pressable>
    );
  }
  if (error) return <Text style={[styles.statusLine, styles.errorLine]}>{error}</Text>;
  return null;
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.background },
  flex: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  titleBlock: { maxWidth: 240, gap: 1 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing.sm, maxWidth: 240 },
  title: { fontSize: theme.fontSize.base, fontFamily: theme.fonts.bold, flexShrink: 1 },
  subtitle: { fontSize: theme.fontSize.xs, color: theme.colors.mutedForeground },
  dot: { width: 8, height: 8, borderRadius: 4 },
  dotLive: { backgroundColor: theme.colors.completed },
  dotWait: { backgroundColor: theme.colors.started },
  dotIdle: { backgroundColor: theme.colors.cancelled },
  dotBad: { backgroundColor: theme.colors.destructive },
  stop: {
    paddingHorizontal: theme.spacing.md,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.destructiveSoft,
  },
  stopLabel: {
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fonts.bold,
    color: theme.colors.destructive,
  },
  pressed: { opacity: 0.7 },
  list: { padding: theme.spacing.md, gap: theme.spacing.md },
  edge: { alignItems: "center", gap: theme.spacing.xs, paddingVertical: theme.spacing.md },
  earlier: {
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    borderRadius: theme.radius.pill,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  earlierLabel: { fontSize: theme.fontSize.sm, fontFamily: theme.fonts.medium },
  muted: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  statusLine: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.mutedForeground,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.xs,
  },
  errorLine: { color: theme.colors.destructive },
  linkBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.xs,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.hairline,
  },
  linkLabel: { fontSize: theme.fontSize.sm, fontFamily: theme.fonts.bold },
  linkTitle: { flex: 1, fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.sm,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.sm,
    backgroundColor: theme.colors.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.hairline,
  },
  bannerText: { flex: 1, fontSize: theme.fontSize.sm },
  errorText: { fontSize: theme.fontSize.sm, color: theme.colors.destructive },
}));
