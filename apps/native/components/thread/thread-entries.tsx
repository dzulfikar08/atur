import { Ionicons } from "@expo/vector-icons";
import { memo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { AuthedImage } from "@/components/authed-image";
import { MarkdownBody } from "@/components/markdown-view";
import { DiffView } from "@/components/thread/diff-view";
import { Button, Mono, Text, type IconName } from "@/components/ui";
import { threadImagePath } from "@/lib/thread-api";
import {
  ANSWER_LABEL,
  promptFromLabel,
  QUESTION_REPLY_LABEL,
  threadToolIcon,
  usageLimitText,
} from "@/lib/thread-meta";
import { diffStats, tailLines, type ThreadEntry } from "@/lib/thread-transcript";
import type { ThreadFileChange, ThreadImageRef } from "@/lib/thread-wire";

/** Lines of a running tool's output shown without expanding it. */
const RUNNING_TAIL = 4;
/** Widest a prompt's image thumbnail is drawn, in points. */
const PROMPT_THUMBNAIL = 120;

type EntryOf<K extends ThreadEntry["kind"]> = Extract<ThreadEntry, { kind: K }>;

function Chevron({ open }: { open: boolean }) {
  const { theme } = useUnistyles();
  return (
    <Ionicons
      name={open ? "chevron-up" : "chevron-down"}
      size={14}
      color={theme.colors.mutedForeground}
    />
  );
}

/**
 * A prompt: the user's own as a bubble on the right; one another thread or a
 * pull request sent as a labelled card on the left. Its images show under it.
 * A long press offers "Go back to here" when `onLongPress` is given.
 */
function PromptBubble({
  entry,
  threadId,
  onLongPress,
}: {
  entry: EntryOf<"prompt">;
  threadId: string;
  onLongPress?: (entry: EntryOf<"prompt">) => void;
}) {
  const { theme } = useUnistyles();
  const from = promptFromLabel(entry.from);
  const images = entry.images ?? [];
  const body = (
    <>
      {from ? (
        <View style={styles.fromHead}>
          <Ionicons
            name={
              entry.from?.origin === "pullRequest"
                ? "git-pull-request-outline"
                : "git-branch-outline"
            }
            size={13}
            color={theme.colors.mutedForeground}
          />
          <Text style={styles.fromLabel} numberOfLines={1}>
            {from}
          </Text>
        </View>
      ) : null}
      {entry.text ? (
        <Text style={from ? styles.fromText : styles.userText} selectable={!onLongPress}>
          {entry.text}
        </Text>
      ) : null}
      {images.length > 0 ? (
        <View style={styles.promptImages}>
          {images.map((image) => (
            <PromptImage key={image.hash} image={image} threadId={threadId} />
          ))}
        </View>
      ) : null}
      {entry.steer ? <Text style={styles.steer}>Sent into the running turn</Text> : null}
    </>
  );
  const style = from ? styles.fromCard : styles.userBubble;
  if (!onLongPress) {
    return (
      <View style={style} accessibilityLabel={from ? `${from}: ${entry.text}` : undefined}>
        {body}
      </View>
    );
  }
  return (
    <Pressable
      onLongPress={() => onLongPress(entry)}
      delayLongPress={400}
      accessibilityRole="button"
      accessibilityLabel={from ? `${from}: ${entry.text}` : `Your message: ${entry.text}`}
      accessibilityHint="Long press for options, such as going back to here"
      accessibilityActions={[{ name: "longpress", label: "Options" }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === "longpress") onLongPress(entry);
      }}
      style={({ pressed }) => [style, pressed && styles.pressed]}
    >
      {body}
    </Pressable>
  );
}

/** A prompt's image as a small thumbnail; tapping opens it larger. */
function PromptImage({ image, threadId }: { image: ThreadImageRef; threadId: string }) {
  const [open, setOpen] = useState(false);
  const { width: screenWidth } = useWindowDimensions();
  const widest = open ? screenWidth * 0.75 : PROMPT_THUMBNAIL;
  const width = Math.min(widest, image.width, (widest * 2 * image.width) / image.height);
  const size = { width, height: (width * image.height) / image.width };
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={`Attached image, ${image.width} by ${image.height}`}
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen((v) => !v)}
      style={styles.promptImage}
    >
      <AuthedImage
        src={threadImagePath(threadId, image.hash, !open)}
        style={size}
        resizeMode="contain"
        resizeMethod="resize"
      />
    </Pressable>
  );
}

function Reply({ entry }: { entry: EntryOf<"reply"> }) {
  if (!entry.text) return null;
  return (
    <View style={styles.reply}>
      <MarkdownBody source={entry.text} />
    </View>
  );
}

function Reasoning({ entry }: { entry: EntryOf<"reasoning"> }) {
  const { theme } = useUnistyles();
  const [open, setOpen] = useState(false);
  if (!entry.text.trim()) return null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Reasoning"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={styles.inlineHead}
      >
        <Ionicons name="bulb-outline" size={14} color={theme.colors.mutedForeground} />
        <Text style={styles.inlineLabel}>Thinking</Text>
        <Chevron open={open} />
      </Pressable>
      {open ? (
        <Text style={styles.reasoning} selectable>
          {entry.text.trim()}
        </Text>
      ) : null}
    </View>
  );
}

function Tool({ entry }: { entry: EntryOf<"tool"> }) {
  const { theme } = useUnistyles();
  const [open, setOpen] = useState(false);
  const output = entry.output.replace(/\n+$/, "");
  const running = entry.ok === null;
  const status = running ? "running" : entry.ok ? "done" : "failed";
  return (
    <View style={styles.card}>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        disabled={!output}
        accessibilityRole="button"
        accessibilityLabel={`${entry.title || entry.tool}, ${status}${entry.approval ? `, ${ANSWER_LABEL[entry.approval].toLowerCase()}` : ""}`}
        accessibilityState={{ expanded: open }}
        style={styles.cardHead}
      >
        <Ionicons
          name={threadToolIcon(entry.tool) as IconName}
          size={14}
          color={theme.colors.mutedForeground}
        />
        <Mono style={styles.toolTitle} numberOfLines={open ? undefined : 2}>
          {entry.title || entry.tool}
        </Mono>
        {running ? <ActivityIndicator size="small" /> : null}
        {entry.ok === true ? (
          <Ionicons name="checkmark-circle" size={15} color={theme.colors.completed} />
        ) : null}
        {entry.ok === false ? (
          <Ionicons name="alert-circle" size={15} color={theme.colors.destructive} />
        ) : null}
        {output ? <Chevron open={open} /> : null}
      </Pressable>
      {entry.approval ? (
        <View style={styles.allowed}>
          <Ionicons name="hand-left-outline" size={12} color={theme.colors.mutedForeground} />
          <Text style={styles.allowedLabel}>{ANSWER_LABEL[entry.approval]}</Text>
        </View>
      ) : null}
      {output && (open || running) ? (
        <ScrollView horizontal nestedScrollEnabled style={styles.output}>
          <ScrollView nestedScrollEnabled style={open ? styles.outputTall : undefined}>
            <Mono style={[styles.outputText, entry.ok === false && styles.failed]} selectable>
              {open ? output : tailLines(output, RUNNING_TAIL)}
            </Mono>
          </ScrollView>
        </ScrollView>
      ) : null}
    </View>
  );
}

const CHANGE_ICON: Record<ThreadFileChange["change"], IconName> = {
  add: "add-circle-outline",
  update: "ellipse-outline",
  delete: "remove-circle-outline",
};

function FileRow({ change }: { change: ThreadFileChange }) {
  const { theme } = useUnistyles();
  const [open, setOpen] = useState(false);
  const stats = change.diff ? diffStats(change.diff) : null;
  const color =
    change.change === "add"
      ? theme.colors.completed
      : change.change === "delete"
        ? theme.colors.urgent
        : theme.colors.mutedForeground;
  return (
    <View>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        disabled={!change.diff}
        accessibilityRole="button"
        accessibilityLabel={`${change.change} ${change.path}`}
        accessibilityState={{ expanded: open }}
        style={styles.fileRow}
      >
        <Ionicons name={CHANGE_ICON[change.change]} size={14} color={color} />
        <Mono style={styles.path} numberOfLines={1} ellipsizeMode="head">
          {change.path}
        </Mono>
        {stats ? <DiffCounts {...stats} /> : null}
        {change.diff ? <Chevron open={open} /> : null}
      </Pressable>
      {open && change.diff ? <DiffView diff={change.diff} /> : null}
    </View>
  );
}

function DiffCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <Text style={styles.counts}>
      <Text style={[styles.counts, styles.added]}>+{added}</Text>{" "}
      <Text style={[styles.counts, styles.removed]}>−{removed}</Text>
    </Text>
  );
}

function Files({ entry }: { entry: EntryOf<"files"> }) {
  const { theme } = useUnistyles();
  if (entry.changes.length === 0) return null;
  const count = entry.changes.length;
  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <Ionicons name="documents-outline" size={14} color={theme.colors.mutedForeground} />
        <Text style={styles.cardTitle}>
          {count === 1 ? "1 file changed" : `${count} files changed`}
        </Text>
      </View>
      {entry.changes.map((change) => (
        <FileRow key={change.path} change={change} />
      ))}
    </View>
  );
}

function TurnDiff({ entry }: { entry: EntryOf<"diff"> }) {
  const { theme } = useUnistyles();
  const [open, setOpen] = useState(false);
  if (!entry.diff.trim()) return null;
  return (
    <View style={styles.card}>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel="Changes in this turn"
        accessibilityState={{ expanded: open }}
        style={styles.cardHead}
      >
        <Ionicons name="git-compare-outline" size={14} color={theme.colors.mutedForeground} />
        <Text style={styles.cardTitle}>Changes</Text>
        <DiffCounts {...diffStats(entry.diff)} />
        <Chevron open={open} />
      </Pressable>
      {open ? <DiffView diff={entry.diff} /> : null}
    </View>
  );
}

function Approval({ entry, highlight }: { entry: EntryOf<"approval">; highlight: boolean }) {
  const { theme } = useUnistyles();
  const waiting = entry.answer === "waiting";
  const denied = entry.answer === "deny" || entry.answer === "denyStop";
  return (
    <View
      style={[styles.card, styles.approval, (waiting || highlight) && styles.approvalPending]}
      accessibilityLabel={`Approval: ${entry.approval.title}, ${ANSWER_LABEL[entry.answer]}`}
    >
      <View style={styles.approvalHead}>
        <Ionicons
          name="hand-left-outline"
          size={14}
          color={waiting ? theme.colors.needsYou : theme.colors.mutedForeground}
        />
        <Text
          style={[
            styles.approvalLabel,
            waiting && { color: theme.colors.needsYou },
            denied && { color: theme.colors.destructive },
          ]}
        >
          {ANSWER_LABEL[entry.answer]}
        </Text>
      </View>
      <View style={styles.approvalBody}>
        <Ionicons
          name={threadToolIcon(entry.approval.tool) as IconName}
          size={14}
          color={theme.colors.mutedForeground}
        />
        <Mono style={styles.toolTitle} selectable>
          {entry.approval.title}
        </Mono>
      </View>
    </View>
  );
}

/** A question the agent asked, once answered or skipped: a small line in the transcript. */
function Question({ entry }: { entry: EntryOf<"question"> }) {
  const { theme } = useUnistyles();
  const first = entry.question.questions[0];
  const text = first?.text || first?.header || "Question";
  const more = entry.question.questions.length - 1;
  const reply = QUESTION_REPLY_LABEL[entry.reply];
  return (
    <View style={styles.question} accessibilityLabel={`Question: ${text}, ${reply}`}>
      <Ionicons
        name="help-circle-outline"
        size={14}
        color={entry.reply === "waiting" ? theme.colors.needsYou : theme.colors.mutedForeground}
      />
      <Text style={styles.questionText} numberOfLines={2}>
        {more > 0 ? `${text} (+${more} more)` : text}
      </Text>
      <Text
        style={[
          styles.questionReply,
          entry.reply === "waiting" && { color: theme.colors.needsYou },
        ]}
      >
        {reply}
      </Text>
    </View>
  );
}

/** A plan the agent proposed; "Carry out the plan" on the newest one while in plan mode. */
function Plan({
  entry,
  action,
}: {
  entry: EntryOf<"plan">;
  action?: { busy: boolean; onPress: () => void } | null;
}) {
  const { theme } = useUnistyles();
  if (!entry.text.trim()) return null;
  return (
    <View style={[styles.card, styles.plan]}>
      <View style={styles.cardHead}>
        <Ionicons name="list-outline" size={14} color={theme.colors.mutedForeground} />
        <Text style={styles.cardTitle}>Plan</Text>
      </View>
      <View style={styles.planBody}>
        <MarkdownBody source={entry.text} />
      </View>
      {action ? (
        <View style={styles.planAction}>
          <Button
            label="Carry out the plan"
            icon="play-outline"
            loading={action.busy}
            onPress={action.onPress}
          />
        </View>
      ) : null}
    </View>
  );
}

/** The agent handed work to another thread: tapping opens it. */
function Delegated({
  entry,
  onOpen,
}: {
  entry: EntryOf<"delegated">;
  onOpen?: (bareId: string) => void;
}) {
  const { theme } = useUnistyles();
  const title = entry.thread.title.trim() || "another thread";
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Delegated to ${title}. Opens that thread.`}
      disabled={!onOpen}
      onPress={() => onOpen?.(entry.thread.id)}
      style={({ pressed }) => [styles.delegated, pressed && styles.pressed]}
    >
      <Ionicons name="git-branch-outline" size={14} color={theme.colors.mutedForeground} />
      <Text style={styles.delegatedText} numberOfLines={1}>
        Delegated to <Text style={styles.delegatedTitle}>{title}</Text>
      </Text>
      <Ionicons name="chevron-forward" size={14} color={theme.colors.mutedForeground} />
    </Pressable>
  );
}

function Limit({ entry }: { entry: EntryOf<"limit"> }) {
  const { theme } = useUnistyles();
  return (
    <Text
      style={[
        styles.notice,
        { color: entry.reached ? theme.colors.amber : theme.colors.mutedForeground },
      ]}
      selectable
    >
      {usageLimitText(entry)}
    </Text>
  );
}

function Notice({ entry }: { entry: EntryOf<"notice"> }) {
  const { theme } = useUnistyles();
  const color =
    entry.tone === "error"
      ? theme.colors.destructive
      : entry.tone === "warning"
        ? theme.colors.amber
        : theme.colors.mutedForeground;
  return (
    <Text style={[styles.notice, { color }]} selectable>
      {entry.text}
    </Text>
  );
}

/** Widest a thumbnail is drawn, in points; its file is at most 480 pixels a side. */
const THUMBNAIL_WIDTH = 240;

/** A screenshot the agent read: its thumbnail, and the image itself once tapped. */
function ThreadImage({ entry, threadId }: { entry: EntryOf<"image">; threadId: string }) {
  const [open, setOpen] = useState(false);
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  // An opened full-page screenshot stays within three screens' height.
  const widest = open ? screenWidth - 32 : THUMBNAIL_WIDTH;
  const tallest = open ? screenHeight * 3 : THUMBNAIL_WIDTH * 4;
  const width = Math.min(widest, entry.width, (tallest * entry.width) / entry.height);
  const size = { width, height: (width * entry.height) / entry.width };
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={`Image, ${entry.width} by ${entry.height}`}
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen((v) => !v)}
      style={styles.image}
    >
      {/* The thumbnail stays under the image itself while that loads. */}
      <AuthedImage
        src={threadImagePath(threadId, entry.hash, true)}
        style={size}
        resizeMode="contain"
      />
      {open ? (
        <AuthedImage
          src={threadImagePath(threadId, entry.hash, false)}
          style={[size, StyleSheet.absoluteFill]}
          resizeMode="contain"
          // Android decodes at the drawn size, not a tall screenshot's full one.
          resizeMethod="resize"
        />
      ) : null}
    </Pressable>
  );
}

/** One transcript entry; `highlight` marks the approval a notification pointed at. */
export type PromptEntry = EntryOf<"prompt">;

export const ThreadEntryRow = memo(function ThreadEntryRow({
  entry,
  threadId,
  highlight = false,
  onPromptLongPress,
  planAction,
  onOpenThread,
}: {
  entry: ThreadEntry;
  /** The thread's id, for reading its images. */
  threadId: string;
  highlight?: boolean;
  /** For a prompt that offers options on a long press (going back to it). */
  onPromptLongPress?: (entry: EntryOf<"prompt">) => void;
  /** For the plan entry that may be carried out. */
  planAction?: { busy: boolean; onPress: () => void } | null;
  /** Opens a thread on the same machine by its bare session id. */
  onOpenThread?: (bareId: string) => void;
}) {
  switch (entry.kind) {
    case "prompt":
      return <PromptBubble entry={entry} threadId={threadId} onLongPress={onPromptLongPress} />;
    case "question":
      return <Question entry={entry} />;
    case "plan":
      return <Plan entry={entry} action={planAction} />;
    case "delegated":
      return <Delegated entry={entry} onOpen={onOpenThread} />;
    case "limit":
      return <Limit entry={entry} />;
    case "reply":
      return <Reply entry={entry} />;
    case "reasoning":
      return <Reasoning entry={entry} />;
    case "tool":
      return <Tool entry={entry} />;
    case "files":
      return <Files entry={entry} />;
    case "diff":
      return <TurnDiff entry={entry} />;
    case "approval":
      return <Approval entry={entry} highlight={highlight} />;
    case "notice":
      return <Notice entry={entry} />;
    case "image":
      return <ThreadImage entry={entry} threadId={threadId} />;
  }
});

const styles = StyleSheet.create((theme) => ({
  image: {
    alignSelf: "flex-start",
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.muted,
    overflow: "hidden",
  },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "85%",
    backgroundColor: theme.colors.muted,
    borderRadius: theme.radius.lg,
    borderBottomRightRadius: theme.radius.sm,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  userText: { fontSize: theme.fontSize.base, lineHeight: 22 },
  pressed: { opacity: 0.7 },
  fromCard: {
    alignSelf: "flex-start",
    maxWidth: "90%",
    gap: theme.spacing.xs,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    borderStyle: "dashed",
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  fromHead: { flexDirection: "row", alignItems: "center", gap: theme.spacing.xs },
  fromLabel: {
    flexShrink: 1,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.bold,
    color: theme.colors.mutedForeground,
  },
  fromText: { fontSize: theme.fontSize.sm, lineHeight: 20 },
  promptImages: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing.xs,
    marginTop: theme.spacing.xs,
  },
  promptImage: {
    borderRadius: theme.radius.sm,
    overflow: "hidden",
    backgroundColor: theme.colors.card,
  },
  steer: {
    marginTop: theme.spacing.xs,
    fontSize: theme.fontSize.xs,
    color: theme.colors.mutedForeground,
  },
  allowed: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.xs,
    paddingHorizontal: theme.spacing.md,
    paddingBottom: theme.spacing.sm,
    marginTop: -theme.spacing.xs,
  },
  allowedLabel: { fontSize: theme.fontSize.xs, color: theme.colors.mutedForeground },
  question: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.sm,
    paddingHorizontal: theme.spacing.xs,
  },
  questionText: { flex: 1, fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  questionReply: {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.bold,
    color: theme.colors.mutedForeground,
  },
  plan: { gap: 0 },
  planBody: { paddingHorizontal: theme.spacing.md, paddingBottom: theme.spacing.md },
  planAction: { paddingHorizontal: theme.spacing.md, paddingBottom: theme.spacing.md },
  delegated: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.xs,
    alignSelf: "center",
    maxWidth: "90%",
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    borderRadius: theme.radius.pill,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  delegatedText: {
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.mutedForeground,
  },
  delegatedTitle: { fontFamily: theme.fonts.bold, color: theme.colors.foreground },
  reply: { paddingHorizontal: theme.spacing.xs },
  inlineHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.xs,
    paddingHorizontal: theme.spacing.xs,
    paddingVertical: 2,
  },
  inlineLabel: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  reasoning: {
    fontSize: theme.fontSize.sm,
    lineHeight: 19,
    color: theme.colors.mutedForeground,
    paddingHorizontal: theme.spacing.xs,
    paddingTop: theme.spacing.xs,
  },
  card: {
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
    overflow: "hidden",
  },
  cardHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.sm,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  cardTitle: { flex: 1, fontSize: theme.fontSize.sm, fontFamily: theme.fonts.bold },
  toolTitle: { flex: 1, fontSize: 12, color: theme.colors.foreground },
  output: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.hairline,
    backgroundColor: theme.colors.muted,
  },
  outputTall: { maxHeight: 320 },
  outputText: { fontSize: 12, lineHeight: 17, padding: theme.spacing.md },
  failed: { color: theme.colors.destructive },
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.sm,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.hairline,
  },
  path: { flex: 1, fontSize: 12, color: theme.colors.foreground },
  counts: { fontSize: theme.fontSize.xs, fontFamily: theme.fonts.mono },
  added: { color: theme.colors.completed },
  removed: { color: theme.colors.urgent },
  approval: { padding: theme.spacing.md, gap: theme.spacing.sm },
  approvalPending: { borderColor: theme.colors.needsYou, borderWidth: 2 },
  approvalHead: { flexDirection: "row", alignItems: "center", gap: theme.spacing.xs },
  approvalLabel: {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.bold,
    textTransform: "uppercase",
    letterSpacing: 0.6,
    color: theme.colors.mutedForeground,
  },
  approvalBody: { flexDirection: "row", alignItems: "flex-start", gap: theme.spacing.sm },
  notice: {
    fontSize: theme.fontSize.sm,
    textAlign: "center",
    paddingHorizontal: theme.spacing.lg,
  },
}));
