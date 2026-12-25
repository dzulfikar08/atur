import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, TextInput, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { Text } from "@/components/ui";
import {
  EMPTY_DRAFT,
  pickOption,
  questionAnswers,
  takesText,
  type QuestionDraft,
} from "@/lib/thread-meta";
import type { QuestionAnswer, ThreadQuestion, ThreadQuestionRequest } from "@/lib/thread-wire";

/**
 * The questions the agent waits on, above the composer: each with its header,
 * text and options (radio for one choice, checkboxes for several, with their
 * descriptions), a text field where the question takes text, then Answer
 * (once every question is answered) and Skip (declines them all).
 */
export function QuestionCard({
  request,
  waiting,
  busy,
  onAnswer,
  onSkip,
}: {
  request: ThreadQuestionRequest;
  /** How many question requests wait in all (this one included). */
  waiting: number;
  busy: boolean;
  onAnswer: (answers: QuestionAnswer[]) => void;
  onSkip: () => void;
}) {
  const { theme } = useUnistyles();
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() =>
    request.questions.map(() => EMPTY_DRAFT),
  );
  const answers = questionAnswers(request, drafts);
  const set = (index: number, draft: QuestionDraft) =>
    setDrafts((prev) => prev.map((d, i) => (i === index ? draft : d)));

  return (
    <View style={styles.card} accessibilityLabel="The agent asks you">
      <View style={styles.head}>
        <Ionicons name="help-circle-outline" size={16} color={theme.colors.needsYou} />
        <Text style={styles.label}>
          {request.questions.length > 1 ? `${request.questions.length} questions` : "Question"}
        </Text>
        {waiting > 1 ? <Text style={styles.more}>1 of {waiting}</Text> : null}
        {busy ? <ActivityIndicator size="small" /> : null}
      </View>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.questions}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {request.questions.map((question, index) => (
          <QuestionBlock
            key={index}
            question={question}
            draft={drafts[index] ?? EMPTY_DRAFT}
            disabled={busy}
            onChange={(draft) => set(index, draft)}
          />
        ))}
      </ScrollView>
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Answer"
          accessibilityHint={answers ? undefined : "Answer every question first"}
          accessibilityState={{ disabled: busy || !answers }}
          disabled={busy || !answers}
          onPress={() => answers && onAnswer(answers)}
          style={({ pressed }) => [
            styles.action,
            styles.primary,
            pressed && styles.pressed,
            (busy || !answers) && styles.disabled,
          ]}
        >
          <Text style={[styles.actionLabel, { color: theme.colors.primaryForeground }]}>
            Answer
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Skip the question"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={onSkip}
          style={({ pressed }) => [
            styles.action,
            styles.outline,
            pressed && styles.pressed,
            busy && styles.disabled,
          ]}
        >
          <Text style={styles.actionLabel}>Skip</Text>
        </Pressable>
      </View>
    </View>
  );
}

function QuestionBlock({
  question,
  draft,
  disabled,
  onChange,
}: {
  question: ThreadQuestion;
  draft: QuestionDraft;
  disabled: boolean;
  onChange: (draft: QuestionDraft) => void;
}) {
  const { theme } = useUnistyles();
  const multi = question.multiSelect;
  return (
    <View style={styles.question}>
      {question.header ? <Text style={styles.header}>{question.header}</Text> : null}
      {question.text ? (
        <Text style={styles.text} selectable>
          {question.text}
        </Text>
      ) : null}
      {question.options.length > 0 ? (
        <View accessibilityRole={multi ? undefined : "radiogroup"} style={styles.options}>
          {question.options.map((option) => {
            const selected = draft.selected.includes(option.label);
            const icon = multi
              ? selected
                ? "checkbox"
                : "square-outline"
              : selected
                ? "radio-button-on"
                : "radio-button-off";
            return (
              <Pressable
                key={option.label}
                accessibilityRole={multi ? "checkbox" : "radio"}
                accessibilityLabel={
                  option.description ? `${option.label}, ${option.description}` : option.label
                }
                accessibilityState={{ checked: selected, disabled }}
                disabled={disabled}
                onPress={() => onChange(pickOption(question, draft, option.label))}
                style={({ pressed }) => [
                  styles.option,
                  selected && styles.optionSelected,
                  pressed && styles.pressed,
                ]}
              >
                <Ionicons
                  name={icon}
                  size={18}
                  color={selected ? theme.colors.foreground : theme.colors.mutedForeground}
                />
                <View style={styles.optionBody}>
                  <Text style={styles.optionLabel}>{option.label}</Text>
                  {option.description ? (
                    <Text style={styles.optionDescription}>{option.description}</Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {takesText(question) ? (
        <TextInput
          value={draft.text}
          onChangeText={(text) => onChange({ ...draft, text })}
          editable={!disabled}
          multiline
          placeholder={question.options.length > 0 ? "Or type your own answer" : "Your answer"}
          placeholderTextColor={theme.colors.mutedForeground}
          style={styles.input}
          accessibilityLabel={`Answer to ${question.header || question.text || "the question"}`}
          autoCapitalize="sentences"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    gap: theme.spacing.md,
    marginHorizontal: theme.spacing.sm,
    marginBottom: theme.spacing.xs,
    padding: theme.spacing.md,
    borderRadius: theme.radius.lg,
    borderWidth: 2,
    borderColor: theme.colors.needsYou,
    backgroundColor: theme.colors.card,
  },
  scroll: { flexGrow: 0, maxHeight: 320 },
  questions: { gap: theme.spacing.lg },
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
  question: { gap: theme.spacing.sm },
  header: {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.bold,
    color: theme.colors.mutedForeground,
  },
  text: { fontSize: theme.fontSize.base, lineHeight: 22 },
  options: { gap: theme.spacing.xs },
  option: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing.sm,
    padding: theme.spacing.sm,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
  },
  optionSelected: { borderColor: theme.colors.foreground },
  optionBody: { flex: 1, gap: 2 },
  optionLabel: { fontSize: theme.fontSize.sm, fontFamily: theme.fonts.bold },
  optionDescription: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  input: {
    minHeight: 40,
    maxHeight: 120,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontFamily: theme.fonts.regular,
  },
  actions: { flexDirection: "row", gap: theme.spacing.sm },
  action: {
    flex: 1,
    minHeight: 44,
    borderRadius: theme.radius.md,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing.sm,
  },
  primary: { backgroundColor: theme.colors.primary },
  outline: {
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  actionLabel: { fontSize: theme.fontSize.sm, fontFamily: theme.fonts.bold, textAlign: "center" },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.5 },
}));
