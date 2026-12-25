import "@/unistyles";
import { Ionicons } from "@expo/vector-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { MicButton } from "@/components/mic-button";
import {
  Button,
  Chip,
  ErrorNote,
  Input,
  ListGroup,
  ListRow,
  SectionTitle,
  Sheet,
  Text,
} from "@/components/ui";
import {
  threadApi,
  type ThreadAccess,
  type ThreadAgent,
  type ThreadMachine,
} from "@/lib/thread-api";
import { ACCESS_OPTIONS, AGENT_LABEL, modelChoices } from "@/lib/thread-meta";

export function openThread(threadId: string, approval?: string) {
  router.push({
    pathname: "/thread/[threadId]",
    params: approval ? { threadId, approval } : { threadId },
  });
}

/** An Atur issue a new thread works on (ATUR-11). */
export interface ThreadIssue {
  /** Issue uuid. */
  id: string;
  /** `ATUR-11`. */
  key: string;
  name: string;
  /** updated_at of the issue as shown: the prompt is this version of it. */
  updatedAt: string;
  /** The workspace posts finished turns to the issue (on_done "review"). */
  review?: boolean;
}

/**
 * "New thread" sheet: machine (when several run threads), agent, project,
 * access, optional model and the first prompt → POST /api/threads, then the
 * new thread opens. With `issue`, the Worker builds the first prompt from the
 * issue (the prompt field is an optional note) and links the thread to it.
 */
export function useThreadCreate(
  machines: readonly ThreadMachine[],
  issue?: ThreadIssue,
): {
  open: () => void;
  sheet: ReactNode;
} {
  const [visible, setVisible] = useState(false);
  // Remounted per opening so every new thread starts from a clean form.
  const [session, setSession] = useState(0);
  const sheet = (
    <Sheet
      visible={visible}
      tall
      title={issue ? `Agent thread for ${issue.key}` : "New thread"}
      onClose={() => setVisible(false)}
    >
      {visible ? (
        <ThreadForm
          key={session}
          issue={issue}
          machines={machines.filter((m) => m.supported)}
          onCreated={(id) => {
            setVisible(false);
            openThread(id);
          }}
        />
      ) : null}
    </Sheet>
  );
  return {
    open: () => {
      setSession((s) => s + 1);
      setVisible(true);
    },
    sheet,
  };
}

function ThreadForm({
  machines,
  issue,
  onCreated,
}: {
  machines: ThreadMachine[];
  issue?: ThreadIssue;
  onCreated: (threadId: string) => void;
}) {
  const { theme } = useUnistyles();
  const qc = useQueryClient();
  const [machineId, setMachineId] = useState<string | null>(null);
  const machine = machines.find((m) => m.machine === machineId) ?? machines[0];
  const [agentPick, setAgentPick] = useState<ThreadAgent | null>(null);
  const [projectPick, setProjectPick] = useState<string | null>(null);
  const [access, setAccess] = useState<ThreadAccess>("ask");
  const [model, setModel] = useState("");
  /** A model picked from the agent's list; null = the agent's default. */
  const [modelPick, setModelPick] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");

  // Picks that don't exist on the chosen machine fall back to its first available ones.
  const available = machine?.agents.filter((a) => a.available) ?? [];
  const agent = available.find((a) => a.agent === agentPick)?.agent ?? available[0]?.agent ?? null;
  // No pick (or one from another machine) leaves `project` out: the server opens its Home project.
  const project = machine?.projects.find((p) => p.id === projectPick) ?? null;
  // The Terminal lists the agent's models: pick one (a pick from another agent counts as none).
  const models = machine?.agents.find((a) => a.agent === agent)?.models ?? [];
  const pickedModel = models.some((m) => m.id === modelPick) ? modelPick : null;
  const chosenModel = models.length > 0 ? (pickedModel ?? undefined) : model.trim() || undefined;

  const create = useMutation({
    mutationFn: () =>
      threadApi.create({
        machine: machine!.machine,
        project: project?.id,
        agent: agent!,
        model: chosenModel,
        access,
        prompt: issue ? prompt.trim() : prompt,
        ...(issue ? { issue: issue.id, issue_updated_at: issue.updatedAt } : {}),
      }),
    onSuccess: (thread) => {
      void qc.invalidateQueries({ queryKey: ["threads"] });
      onCreated(thread.id);
    },
  });

  if (!machine) {
    return (
      <Text style={styles.hint}>
        None of your machines runs agent threads yet. Update Atur Terminal on your computer and keep
        it connected.
      </Text>
    );
  }

  const check = <Ionicons name="checkmark" size={18} color={theme.colors.foreground} />;
  const accessHint = ACCESS_OPTIONS.find((o) => o.value === access)?.hint;

  return (
    <View style={styles.form}>
      {machines.length > 1 ? (
        <View style={styles.group}>
          <SectionTitle title="Machine" />
          <View style={styles.wrap}>
            {machines.map((m) => (
              <Chip
                key={m.machine}
                label={m.name}
                selected={m.machine === machine.machine}
                onPress={() => setMachineId(m.machine)}
              />
            ))}
          </View>
        </View>
      ) : null}

      <View style={styles.group}>
        <SectionTitle title="Agent" />
        {machine.agents.length === 0 ? (
          <Text style={styles.hint}>This machine reports no agents.</Text>
        ) : (
          <ListGroup>
            {machine.agents.map((a) =>
              a.available ? (
                <ListRow
                  key={a.agent}
                  title={AGENT_LABEL[a.agent]}
                  right={agent === a.agent ? check : undefined}
                  accessibilityLabel={`${AGENT_LABEL[a.agent]}${agent === a.agent ? ", selected" : ""}`}
                  onPress={() => setAgentPick(a.agent)}
                />
              ) : (
                <View key={a.agent} style={styles.unavailable}>
                  <ListRow
                    title={AGENT_LABEL[a.agent]}
                    subtitle={a.reason ?? "Not available on this machine"}
                    accessibilityLabel={`${AGENT_LABEL[a.agent]}, unavailable: ${a.reason ?? "not available on this machine"}`}
                  />
                </View>
              ),
            )}
          </ListGroup>
        )}
      </View>

      {machine.projects.length > 0 ? (
        <View style={styles.group}>
          <SectionTitle title="Project" />
          <ListGroup>
            <ListRow
              icon="home-outline"
              title="Home"
              subtitle="The computer's default project"
              right={project === null ? check : undefined}
              onPress={() => setProjectPick(null)}
            />
            {/* Home has its own row above. */}
            {machine.projects
              .filter((p) => !p.home)
              .map((p) => (
                <ListRow
                  key={p.id}
                  icon="folder-outline"
                  title={p.name}
                  subtitle={p.directory || undefined}
                  right={project?.id === p.id ? check : undefined}
                  onPress={() => setProjectPick(p.id)}
                />
              ))}
          </ListGroup>
        </View>
      ) : null}

      <View style={styles.group}>
        <SectionTitle title="Access" />
        <View style={styles.wrap}>
          {ACCESS_OPTIONS.map((option) => (
            <Chip
              key={option.value}
              label={option.label}
              selected={access === option.value}
              onPress={() => setAccess(option.value)}
            />
          ))}
        </View>
        {accessHint ? <Text style={styles.hint}>{accessHint}</Text> : null}
      </View>

      {models.length > 0 ? (
        <View style={styles.group}>
          <SectionTitle title="Model" />
          <View style={styles.wrap}>
            {modelChoices(models).map((choice) => (
              <Chip
                key={choice.id ?? ""}
                label={choice.label}
                selected={pickedModel === choice.id}
                onPress={() => setModelPick(choice.id)}
              />
            ))}
          </View>
        </View>
      ) : (
        <Input
          label="Model (optional)"
          placeholder="The agent's default"
          value={model}
          onChangeText={setModel}
          autoCapitalize="none"
          autoCorrect={false}
        />
      )}
      {issue ? (
        <Text style={styles.hint}>
          {`The agent starts with ${issue.key} (${issue.name}): its title and description are the first prompt, and the thread is linked to the issue.`}
        </Text>
      ) : null}
      {issue?.review ? (
        <Text style={styles.hint}>
          Finished turns post their diff and summary to this issue, and move it to review.
        </Text>
      ) : null}
      <Input
        label={issue ? "Note (optional)" : "Prompt"}
        labelRight={<MicButton value={prompt} onChangeText={setPrompt} />}
        placeholder={issue ? "Anything to add, e.g. where to start" : "What should the agent do?"}
        value={prompt}
        onChangeText={setPrompt}
        multiline
        autoCapitalize="sentences"
      />
      <ErrorNote error={create.error} />
      <Button
        label="Start thread"
        icon="sparkles-outline"
        loading={create.isPending}
        disabled={!agent || (!issue && prompt.trim() === "")}
        onPress={() => create.mutate()}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: { gap: theme.spacing.lg, paddingBottom: theme.spacing.sm },
  group: { gap: theme.spacing.sm },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm },
  hint: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
  unavailable: { opacity: 0.5 },
}));
