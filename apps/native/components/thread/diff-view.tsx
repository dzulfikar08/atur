import { memo, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import { Text } from "@/components/ui";
import { diffLines } from "@/lib/thread-transcript";

/** Lines shown before "Show all": long diffs stay cheap to lay out. */
const FIRST_LINES = 400;

/**
 * A unified diff in monospace, one colored line per diff line (+ green, - red,
 * @@ blue, file headers bold), scrolling sideways instead of wrapping.
 */
export const DiffView = memo(function DiffView({ diff }: { diff: string }) {
  const lines = useMemo(() => diffLines(diff), [diff]);
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, FIRST_LINES);
  if (lines.length === 0) return <Text style={styles.empty}>No changes.</Text>;
  return (
    <View>
      <ScrollView horizontal nestedScrollEnabled style={styles.scroll}>
        <View style={styles.body}>
          {shown.map((line, i) => (
            <Text key={i} style={[styles.line, styles[line.kind]]} selectable>
              {line.text || " "}
            </Text>
          ))}
        </View>
      </ScrollView>
      {shown.length < lines.length ? (
        <Pressable accessibilityRole="button" onPress={() => setAll(true)} style={styles.more}>
          <Text style={styles.moreText}>Show all {lines.length} lines</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  scroll: { backgroundColor: theme.colors.muted },
  body: { paddingVertical: theme.spacing.sm, paddingHorizontal: theme.spacing.md },
  line: { fontFamily: theme.fonts.mono, fontSize: 12, lineHeight: 17 },
  added: { color: theme.colors.completed },
  removed: { color: theme.colors.urgent },
  hunk: { color: theme.colors.started },
  file: { fontFamily: theme.fonts.monoBold, color: theme.colors.foreground },
  context: { color: theme.colors.foreground },
  empty: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.mutedForeground,
    padding: theme.spacing.md,
  },
  more: { paddingVertical: theme.spacing.sm, alignItems: "center" },
  moreText: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
}));
