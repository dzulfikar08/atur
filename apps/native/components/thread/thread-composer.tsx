import * as Haptics from "expo-haptics";
import { useState } from "react";
import { ActivityIndicator, Alert, TextInput, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { MicButton } from "@/components/mic-button";
import { IconButton } from "@/components/ui";

/**
 * The thread's prompt bar: a multiline draft with dictation and Send. Laid
 * out like the pane composer (components/terminal/prompt-composer.tsx), which
 * types into a terminal; this one posts the text to the thread instead.
 */
export function ThreadComposer({
  onSend,
  placeholder = "Message the agent…",
  disabled = false,
}: {
  /** Resolves once the server took the prompt; a rejection keeps the draft. */
  onSend: (text: string) => Promise<unknown>;
  placeholder?: string;
  /** The thread takes no prompts now (handed to a terminal); the draft stays. */
  disabled?: boolean;
}) {
  const { theme } = useUnistyles();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const canSend = !disabled && !sending && text.trim().length > 0;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      await onSend(text);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setText("");
    } catch (error) {
      Alert.alert("Couldn't send", error instanceof Error ? error.message : undefined);
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.bar}>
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
            <IconButton icon="send" label="Send prompt" onPress={() => void send()} />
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
}));
