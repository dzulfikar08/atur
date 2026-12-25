import "@/unistyles";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { router, Stack } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { KeyboardFrame } from "@/components/keyboard-frame";
import { ApprovalBar } from "@/components/thread/approval-bar";
import { QuestionCard } from "@/components/thread/question-card";
import { QueueList } from "@/components/thread/queue-list";
import { ThreadComposer } from "@/components/thread/thread-composer";
import { openThread } from "@/components/thread/thread-create";
import { ThreadEntryRow, type PromptEntry } from "@/components/thread/thread-entries";
import { EmptyState, Text } from "@/components/ui";
import {
  issueRouteOf,
  siblingThreadId,
  threadApi,
  type QuestionAnswer,
  type ThreadDecision,
  type ThreadHeld,
  type ThreadLink,
  type ThreadPullRequest,
} from "@/lib/thread-api";
import {
  actionErrorText,
  AGENT_LABEL,
  canRewind,
  canStop,
  heldText,
  threadStatusLabel,
  threadTitle,
  turnRunning,
} from "@/lib/thread-meta";
import { useThreadStream, type ThreadStreamStatus } from "@/lib/thread-stream";
import { entrySeq, lastPlanId, screenEntries, type ThreadEntry } from "@/lib/thread-transcript";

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
  const background = stream.info ? stream.background.count : (summary?.background ?? 0);
  const running = turnRunning(state);

  // Approvals and questions answered here hide at once; the stream's resolved events confirm them.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const waiting = stream.pending.filter((a) => !answered.has(a.id));
  const shown = waiting.find((a) => a.id === approval) ?? waiting[0];
  const [answeredQuestions, setAnsweredQuestions] = useState<ReadonlySet<string>>(new Set());
  const questions = stream.questions.filter((q) => !answeredQuestions.has(q.id));
  const question = questions[0];

  const answer = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: ThreadDecision }) =>
      threadApi.answer(threadId, id, decision),
    onSuccess: (_, { id }) => {
      setAnswered((prev) => new Set(prev).add(id));
      void qc.invalidateQueries({ queryKey: ["threads"] });
    },
    onError: (error) => Alert.alert("Couldn't send the answer", actionErrorText(error)),
  });

  const reply = useMutation({
    mutationFn: ({ id, answers }: { id: string; answers: QuestionAnswer[] | null }) =>
      threadApi.question(threadId, id, answers),
    onSuccess: (_, { id }) => {
      setAnsweredQuestions((prev) => new Set(prev).add(id));
      void qc.invalidateQueries({ queryKey: ["threads"] });
    },
    onError: (error) => Alert.alert("Couldn't send the answer", actionErrorText(error)),
  });

  const queueAction = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "remove" | "sendNow" }) =>
      threadApi.queue(threadId, id, action),
    onError: (error, { action }) =>
      Alert.alert(
        action === "remove" ? "Couldn't remove the message" : "Couldn't send the message",
        actionErrorText(error),
      ),
  });

  const resume = useMutation({
    mutationFn: () => threadApi.resume(threadId),
    onError: (error) => Alert.alert("Couldn't go on", actionErrorText(error)),
  });

  const rewind = useMutation({
    mutationFn: ({ prompt, files }: { prompt: number; files: boolean }) =>
      threadApi.rewind(threadId, prompt, files),
    onError: (error) => Alert.alert("Couldn't go back", actionErrorText(error)),
  });

  const carryOut = useMutation({
    mutationFn: async () => {
      await threadApi.settings(threadId, { plan: false });
      await threadApi.prompt(threadId, "Carry out the plan.");
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["threads"] }),
    onError: (error) => Alert.alert("Couldn't start on the plan", actionErrorText(error)),
  });

  const stop = useMutation({
    mutationFn: () => threadApi.interrupt(threadId),
    onError: (error) => Alert.alert("Couldn't stop the agent", actionErrorText(error)),
  });

  const { status, retry } = stream;
  const sendPrompt = useCallback(
    async (text: string, steer: boolean) => {
      await threadApi.prompt(threadId, text, steer);
      void qc.invalidateQueries({ queryKey: ["threads"] });
      // A thread whose stream ended picks up again with the new turn.
      if (status === "closed" || status === "unreachable") retry();
    },
    [threadId, qc, status, retry],
  );

  // "Go back to here" on a long press of one of the user's prompts, when its checkpoint allows.
  const { checkpoint } = stream;
  const queued = stream.queue.prompts.length;
  const rewindRef = useRef(rewind.mutate);
  rewindRef.current = rewind.mutate;
  const onPromptLongPress = useCallback(
    (entry: PromptEntry) => {
      const seq = entrySeq(entry);
      const point = checkpoint(seq);
      if (!canRewind(state, point, queued)) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      const go = (files: boolean) => rewindRef.current({ prompt: seq, files });
      Alert.alert(
        "Go back to here?",
        "The conversation from this message on is hidden and the agent continues from before it.",
        [
          { text: "Cancel", style: "cancel" },
          ...(point?.files
            ? [
                { text: "Go back, keep files", onPress: () => go(false) },
                {
                  text: "Go back and restore files",
                  style: "destructive" as const,
                  onPress: () => go(true),
                },
              ]
            : [{ text: "Go back", style: "destructive" as const, onPress: () => go(false) }]),
        ],
      );
    },
    [checkpoint, state, queued],
  );

  const onOpenThread = useCallback(
    (bare: string) => openThread(siblingThreadId(threadId, bare)),
    [threadId],
  );

  // "Carry out the plan" on the newest plan while the thread is in plan mode and idle.
  const planId = useMemo(() => lastPlanId(stream.entries), [stream.entries]);
  const planMode = stream.settings?.plan === true;
  const { mutate: carryOutPlan, isPending: carrying } = carryOut;
  const planAction = useMemo(
    () => (planMode && !running ? { busy: carrying, onPress: () => carryOutPlan() } : null),
    [planMode, running, carrying, carryOutPlan],
  );

  // Newest at the bottom: an inverted list, so older pages extend the top. What the approval bar
  // and the question card show is left out of the list.
  const shownId = shown?.id ?? null;
  const questionId = question?.id ?? null;
  const rows = useMemo(
    () =>
      screenEntries(stream.entries, {
        approval: shownId,
        questions: new Set(questionId ? [questionId] : []),
      })
        .slice()
        .reverse(),
    [stream.entries, shownId, questionId],
  );
  const { approvalIndex, entries } = stream;
  const highlightId = useMemo(() => {
    if (!approval) return null;
    const index = approvalIndex(approval);
    return index >= 0 ? (entries[index]?.id ?? null) : null;
  }, [approval, approvalIndex, entries]);
  const renderItem = useCallback(
    ({ item }: { item: ThreadEntry }) => (
      <ThreadEntryRow
        entry={item}
        threadId={threadId}
        highlight={item.id === highlightId}
        onPromptLongPress={
          item.kind === "prompt" &&
          !item.from &&
          canRewind(state, checkpoint(entrySeq(item)), queued)
            ? onPromptLongPress
            : undefined
        }
        planAction={item.kind === "plan" && item.id === planId ? planAction : undefined}
        onOpenThread={onOpenThread}
      />
    ),
    [
      highlightId,
      threadId,
      state,
      checkpoint,
      queued,
      onPromptLongPress,
      planId,
      planAction,
      onOpenThread,
    ],
  );

  // A notification's approval: scroll to it once, paging back a little if it is older.
  const listRef = useRef<FlatList<ThreadEntry>>(null);
  const sought = useRef<string | null>(null);
  const seekPages = useRef(0);
  const { loadOlder, moreBefore, loadingOlder } = stream;
  const opened = stream.info !== null;
  const onBar = shownId === approval;
  useEffect(() => {
    if (!approval || !opened || sought.current === approval) return;
    // The approval bar shows it: nothing to scroll to.
    if (onBar) {
      sought.current = approval;
      return;
    }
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
  }, [approval, opened, onBar, rows, highlightId, moreBefore, loadingOlder, loadOlder]);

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
                {[
                  AGENT_LABEL[agent],
                  state ? threadStatusLabel(state, background) : null,
                  summary?.projectName,
                ]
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
        {stream.pullRequests.length > 0 ? (
          <PullRequestChips pullRequests={stream.pullRequests} />
        ) : null}
        {stream.held ? (
          <HeldBanner held={stream.held} busy={resume.isPending} onGoOn={() => resume.mutate()} />
        ) : null}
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
        <QueueList
          queue={stream.queue}
          busy={queueAction.isPending ? (queueAction.variables?.id ?? null) : null}
          onRemove={(prompt) => queueAction.mutate({ id: prompt.id, action: "remove" })}
          onSendNow={(prompt) => queueAction.mutate({ id: prompt.id, action: "sendNow" })}
        />
        {question ? (
          <QuestionCard
            key={question.id}
            request={question}
            waiting={questions.length}
            busy={reply.isPending}
            onAnswer={(answers) => reply.mutate({ id: question.id, answers })}
            onSkip={() => reply.mutate({ id: question.id, answers: null })}
          />
        ) : null}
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
          running={running}
          canSteer={running && questions.length === 0}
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

/** The thread's pull requests as number chips; tapping one opens it. */
function PullRequestChips({ pullRequests }: { pullRequests: readonly ThreadPullRequest[] }) {
  const { theme } = useUnistyles();
  return (
    <View style={styles.prRow}>
      <Ionicons name="git-pull-request-outline" size={14} color={theme.colors.mutedForeground} />
      {pullRequests.map((pr) => (
        <Pressable
          key={pr.url}
          accessibilityRole="link"
          accessibilityLabel={`Pull request ${pr.number}${pr.repository ? ` in ${pr.repository}` : ""}`}
          onPress={() => void WebBrowser.openBrowserAsync(pr.url)}
          hitSlop={4}
          style={({ pressed }) => [styles.prChip, pressed && styles.pressed]}
        >
          <Text style={styles.prLabel}>#{pr.number}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** What other threads sent waits for the user: why, and "Go on" to let it in. */
function HeldBanner({
  held,
  busy,
  onGoOn,
}: {
  held: ThreadHeld;
  busy: boolean;
  onGoOn: () => void;
}) {
  const { theme } = useUnistyles();
  return (
    <View style={styles.banner} accessibilityRole="summary">
      <Ionicons name="pause-circle-outline" size={16} color={theme.colors.amber} />
      <Text style={styles.bannerText}>{heldText(held)}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Go on"
        accessibilityState={{ disabled: busy, busy }}
        disabled={busy}
        onPress={onGoOn}
        hitSlop={6}
        style={({ pressed }) => [styles.goOn, pressed && styles.pressed]}
      >
        {busy ? (
          <ActivityIndicator size="small" color={theme.colors.primaryForeground} />
        ) : (
          <Text style={styles.goOnLabel}>Go on</Text>
        )}
      </Pressable>
    </View>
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
  goOn: {
    minWidth: 64,
    height: 32,
    paddingHorizontal: theme.spacing.md,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.primary,
  },
  goOnLabel: {
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fonts.bold,
    color: theme.colors.primaryForeground,
  },
  prRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing.xs,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.hairline,
  },
  prChip: {
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 2,
    borderRadius: theme.radius.pill,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  prLabel: { fontSize: theme.fontSize.xs, fontFamily: theme.fonts.mono },
  errorText: { fontSize: theme.fontSize.sm, color: theme.colors.destructive },
}));
