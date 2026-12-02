import { Ionicons } from "@expo/vector-icons";
import { memo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { AuthedImage } from "@/components/authed-image";
import { MarkdownBody } from "@/components/markdown-view";
import { DiffView } from "@/components/thread/diff-view";
import { Mono, Text, type IconName } from "@/components/ui";
import { threadImagePath } from "@/lib/thread-api";
import { ANSWER_LABEL, threadToolIcon } from "@/lib/thread-meta";
import { diffStats, tailLines, type ThreadEntry } from "@/lib/thread-transcript";
import type { ThreadFileChange } from "@/lib/thread-wire";

/** Lines of a running tool's output shown without expanding it. */
const RUNNING_TAIL = 4;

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

function PromptBubble({ entry }: { entry: EntryOf<"prompt"> }) {
  return (
    <View style={styles.userBubble}>
      <Text style={styles.userText} selectable>
        {entry.text}
      </Text>
    </View>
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
        accessibilityLabel={`${entry.title || entry.tool}, ${status}`}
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
export const ThreadEntryRow = memo(function ThreadEntryRow({
  entry,
  threadId,
  highlight = false,
}: {
  entry: ThreadEntry;
  /** The thread's id, for reading its images. */
  threadId: string;
  highlight?: boolean;
}) {
  switch (entry.kind) {
    case "prompt":
      return <PromptBubble entry={entry} />;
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
