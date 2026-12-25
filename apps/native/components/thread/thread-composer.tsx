import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, TextInput, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { MicButton } from "@/components/mic-button";
import { Text } from "@/components/ui";
import { actionErrorText } from "@/lib/thread-meta";

/**
 * The thread's prompt bar: a multiline draft with dictation and Send. Laid
 * out like the pane composer (components/terminal/prompt-composer.tsx), which
 * types into a terminal; this one posts the text to the thread instead.
 *
 * While a turn runs (`running`) a message waits in the queue until the agent
 * finishes; the "Don't wait" toggle, or a long press on Send, sends it into the
 * running turn instead (steering), when `canSteer`.
 */
export function ThreadComposer({
  onSend,
  placeholder = "Message the agent…",
  disabled = false,
  running = false,
  canSteer = false,
}: {
  /** Resolves once the server took the prompt; a rejection keeps the draft. */
  onSend: (text: string, steer: boolean) => Promise<unknown>;
  placeholder?: string;
  /** The thread takes no prompts now (handed to a terminal); the draft stays. */
  disabled?: boolean;
  /** A turn runs: what is sent now waits in the queue. */
  running?: boolean;
  /** Sending into the running turn is offered. */
  canSteer?: boolean;
}) {
  const { theme } = useUnistyles();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [steerPick, setSteer] = useState(false);
  const steer = running && canSteer && steerPick;
  const canSend = !disabled && !sending && text.trim().length > 0;

  const send = async (intoTurn: boolean) => {
    if (!canSend) return;
    setSending(true);
    try {
      await onSend(text, intoTurn);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setText("");
      setSteer(false);
    } catch (error) {
      // The draft stays for another try.
      Alert.alert("Couldn't send", actionErrorText(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.bar}>
      {running && !disabled ? (
        <View style={styles.hintRow}>
          <Text style={styles.hint} numberOfLines={2}>
            {steer
              ? "Goes into the running turn."
              : "Your message waits until the agent finishes this turn."}
          </Text>
          {canSteer ? (
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel="Send into the running turn"
              accessibilityState={{ checked: steer }}
              onPress={() => setSteer((v) => !v)}
              hitSlop={6}
              style={({ pressed }) => [
                styles.toggle,
                steer && styles.toggleOn,
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.toggleLabel, steer && styles.toggleLabelOn]}>Don't wait</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <View style={[styles.box, disabled && styles.disabled]}>
        <TextInput
          value={text}
          onChangeText={setText}
          editable={!sending && !disabled}
          multiline
          placeholder={placeholder}
          placeholderTextColor={theme.colors.mutedForeground}
          style={styles.input}
          accessibilityLabel="Prompt"
          autoCapitalize="sentences"
        />
        <View style={styles.toolbar}>
          <MicButton value={text} onChangeText={setText} disabled={sending || disabled} />
          <View style={styles.grow} />
          {sending ? (
            <View style={styles.spinner}>
              <ActivityIndicator color={theme.colors.foreground} />
            </View>
          ) : disabled ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                steer ? "Send into the running turn" : running ? "Queue the message" : "Send prompt"
              }
              accessibilityHint={
                running && canSteer && !steer
                  ? "Long press to send it into the running turn"
                  : undefined
              }
              accessibilityState={{ disabled: !canSend }}
              onPress={() => void send(steer)}
              onLongPress={running && canSteer ? () => void send(true) : undefined}
              delayLongPress={400}
              hitSlop={8}
              style={({ pressed }) => [styles.send, pressed && styles.pressed]}
            >
              <Ionicons name={steer ? "flash" : "send"} size={20} color={theme.colors.foreground} />
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.hairline,
    backgroundColor: theme.colors.background,
  },
  box: {
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  input: {
    minHeight: 40,
    maxHeight: 160,
    paddingHorizontal: theme.spacing.md,
    paddingTop: 10,
    paddingBottom: 4,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontFamily: theme.fonts.regular,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.xs,
    paddingHorizontal: theme.spacing.xs,
    paddingBottom: theme.spacing.xs,
  },
  grow: { flex: 1 },
  disabled: { opacity: 0.5 },
  spinner: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  send: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  pressed: { opacity: 0.6 },
  hintRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.sm,
    paddingHorizontal: theme.spacing.xs,
    paddingBottom: theme.spacing.xs,
  },
  hint: { flex: 1, fontSize: theme.fontSize.xs, color: theme.colors.mutedForeground },
  toggle: {
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 4,
    borderRadius: theme.radius.pill,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
  },
  toggleOn: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  toggleLabel: { fontSize: theme.fontSize.xs, fontFamily: theme.fonts.bold },
  toggleLabelOn: { color: theme.colors.primaryForeground },
}));
