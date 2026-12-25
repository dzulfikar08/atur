import { Ionicons } from "@expo/vector-icons";
import { Pressable, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { Text } from "@/components/ui";
import type { QueuedPrompt, ThreadQueue } from "@/lib/thread-wire";

/**
 * The prompts waiting for the running turn, above the composer: each with
 * Send now (into the running turn, or as the next prompt when none runs) and
 * Remove, and a line when the queue is paused.
 */
export function QueueList({
  queue,
  busy,
  onRemove,
  onSendNow,
}: {
  queue: ThreadQueue;
  /** The prompt an action is under way for. */
  busy: string | null;
  onRemove: (prompt: QueuedPrompt) => void;
  onSendNow: (prompt: QueuedPrompt) => void;
}) {
  const { theme } = useUnistyles();
  if (queue.prompts.length === 0 && !queue.paused) return null;
  const count = queue.prompts.length;
  return (
    <View style={styles.box} accessibilityLabel="Waiting messages">
      <View style={styles.head}>
        <Ionicons name="time-outline" size={14} color={theme.colors.mutedForeground} />
        <Text style={styles.label}>
          {count === 0 ? "Queue" : count === 1 ? "1 message waits" : `${count} messages wait`}
        </Text>
      </View>
      {queue.paused ? (
        <Text style={styles.paused}>Paused. Waiting messages go out when you send them.</Text>
      ) : null}
      {queue.prompts.map((prompt) => {
        const disabled = busy !== null;
        const images = prompt.images.length;
        const text = prompt.text.trim();
        const attached = images === 1 ? "1 image" : `${images} images`;
        const summary = text
          ? images > 0
            ? `${text} · ${attached}`
            : text
          : images > 0
            ? attached
            : "Empty message";
        return (
          <View key={prompt.id} style={styles.row}>
            <Text style={styles.text} numberOfLines={2}>
              {summary}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Send now: ${summary}`}
              accessibilityState={{ disabled, busy: busy === prompt.id }}
              disabled={disabled}
              hitSlop={6}
              onPress={() => onSendNow(prompt)}
              style={({ pressed }) => [styles.button, pressed && styles.pressed]}
            >
              <Text style={styles.buttonLabel}>Send now</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove: ${summary}`}
              accessibilityState={{ disabled }}
              disabled={disabled}
              hitSlop={6}
              onPress={() => onRemove(prompt)}
              style={({ pressed }) => [styles.icon, pressed && styles.pressed]}
            >
              <Ionicons name="close" size={16} color={theme.colors.mutedForeground} />
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  box: {
    gap: theme.spacing.xs,
    marginHorizontal: theme.spacing.sm,
    marginBottom: theme.spacing.xs,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  head: { flexDirection: "row", alignItems: "center", gap: theme.spacing.xs },
  label: {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.bold,
    color: theme.colors.mutedForeground,
  },
  paused: { fontSize: theme.fontSize.sm, color: theme.colors.amber },
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing.sm },
  text: { flex: 1, fontSize: theme.fontSize.sm },
  button: {
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 4,
    borderRadius: theme.radius.pill,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
  },
  buttonLabel: { fontSize: theme.fontSize.xs, fontFamily: theme.fonts.bold },
  icon: { padding: 4 },
  pressed: { opacity: 0.6 },
}));
