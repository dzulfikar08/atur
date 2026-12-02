import { Ionicons } from "@expo/vector-icons";
import { ActivityIndicator, Pressable, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { Mono, Text, type IconName } from "@/components/ui";
import { threadToolIcon } from "@/lib/thread-meta";
import type { ThreadApproval, ThreadDecision } from "@/lib/thread-wire";

type Variant = "primary" | "secondary" | "destructive";

function Action({
  label,
  variant,
  disabled,
  onPress,
}: {
  label: string;
  variant: Variant;
  disabled: boolean;
  onPress: () => void;
}) {
  const { theme } = useUnistyles();
  const palette = {
    primary: { bg: theme.colors.primary, fg: theme.colors.primaryForeground },
    secondary: { bg: theme.colors.card, fg: theme.colors.foreground },
    destructive: { bg: theme.colors.destructiveSoft, fg: theme.colors.destructive },
  }[variant];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        { backgroundColor: palette.bg },
        variant === "secondary" && styles.outline,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.actionLabel, { color: palette.fg }]} numberOfLines={2}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Sticky bar above the composer for the approval the agent waits on: Allow,
 * Allow for this thread (when the agent offers it), Deny, Deny and stop.
 */
export function ApprovalBar({
  approval,
  waiting,
  busy,
  onAnswer,
}: {
  approval: ThreadApproval;
  /** How many approvals wait in all (this one included). */
  waiting: number;
  busy: boolean;
  onAnswer: (decision: ThreadDecision) => void;
}) {
  const { theme } = useUnistyles();
  return (
    <View style={styles.bar} accessibilityLabel="Approval needed">
      <View style={styles.head}>
        <Ionicons name="hand-left-outline" size={15} color={theme.colors.needsYou} />
        <Text style={styles.label}>Needs you</Text>
        {waiting > 1 ? <Text style={styles.more}>1 of {waiting}</Text> : null}
        {busy ? <ActivityIndicator size="small" /> : null}
      </View>
      <View style={styles.body}>
        <Ionicons
          name={threadToolIcon(approval.tool) as IconName}
          size={14}
          color={theme.colors.mutedForeground}
        />
        <Mono style={styles.title} numberOfLines={4} selectable>
          {approval.title}
        </Mono>
      </View>
      <View style={styles.actions}>
        <Action label="Allow" variant="primary" disabled={busy} onPress={() => onAnswer("allow")} />
        {approval.canAllowForSession ? (
          <Action
            label="Allow for this thread"
            variant="secondary"
            disabled={busy}
            onPress={() => onAnswer("allowSession")}
          />
        ) : null}
      </View>
      <View style={styles.actions}>
        <Action label="Deny" variant="secondary" disabled={busy} onPress={() => onAnswer("deny")} />
        <Action
          label="Deny and stop"
          variant="destructive"
          disabled={busy}
          onPress={() => onAnswer("denyStop")}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    gap: theme.spacing.sm,
    marginHorizontal: theme.spacing.sm,
    marginBottom: theme.spacing.xs,
    padding: theme.spacing.md,
    borderRadius: theme.radius.lg,
    borderWidth: 2,
    borderColor: theme.colors.needsYou,
    backgroundColor: theme.colors.card,
  },
  head: { flexDirection: "row", alignItems: "center", gap: theme.spacing.xs },
  label: {
    flex: 1,
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.bold,
    textTransform: "uppercase",
    letterSpacing: 0.6,
    color: theme.colors.needsYou,
  },
  more: { fontSize: theme.fontSize.xs, color: theme.colors.mutedForeground },
  body: { flexDirection: "row", alignItems: "flex-start", gap: theme.spacing.sm },
  title: { flex: 1, fontSize: 12, color: theme.colors.foreground },
  actions: { flexDirection: "row", gap: theme.spacing.sm },
  action: {
    flex: 1,
    minHeight: 44,
    borderRadius: theme.radius.md,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing.sm,
  },
  outline: { borderWidth: 1, borderColor: theme.colors.hairline },
  actionLabel: { fontSize: theme.fontSize.sm, fontFamily: theme.fonts.bold, textAlign: "center" },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.5 },
}));
