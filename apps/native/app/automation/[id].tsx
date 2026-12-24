import "@/unistyles";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import * as Clipboard from "expo-clipboard";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { Alert, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import {
  Button,
  ErrorNote,
  Input,
  ListGroup,
  ListRow,
  Screen,
  SectionTitle,
  Text,
} from "@/components/ui";
import {
  automationApi,
  describeEvery,
  describeRun,
  describeTrigger,
  describeWorktree,
  intervalConfig,
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  RUN_LABEL,
  validBaseRef,
  type Automation,
} from "@/lib/automations";

const AGENT_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  zai: "Z.ai",
};

/**
 * An interval's period and the worktree setting, edited in place. Only what
 * changed is sent, so other settings (edited on the web) stay as they are.
 */
function Settings({ a, onSaved }: { a: Automation; onSaved: () => void }) {
  const everyMs =
    a.trigger === "schedule" && a.config.kind === "interval" ? a.config.every_ms : null;
  const [minutes, setMinutes] = useState(
    typeof everyMs === "number" ? String(everyMs / 60_000) : "",
  );
  const [worktree, setWorktree] = useState(a.worktree !== null);
  const [baseRef, setBaseRef] = useState(a.worktree?.base_ref ?? "");
  const [fromOrigin, setFromOrigin] = useState(a.worktree?.from_origin ?? true);
  // A worktree needs a new thread in a project (Home holds none).
  const canWorktree = a.destination === "new" && a.project !== null;
  const interval = typeof everyMs === "number" ? intervalConfig(minutes) : null;
  const refOk = baseRef.trim() === "" || validBaseRef(baseRef.trim());
  const save = useMutation({
    mutationFn: () =>
      automationApi.update(a.id, {
        ...(interval && interval.every_ms !== everyMs ? { config: interval } : {}),
        ...(canWorktree
          ? {
              worktree: worktree
                ? { base_ref: baseRef.trim() || null, from_origin: fromOrigin }
                : null,
            }
          : {}),
      }),
    onSuccess: onSaved,
  });
  if (typeof everyMs !== "number" && !canWorktree) return null;
  const ready = (typeof everyMs !== "number" || interval !== null) && (!worktree || refOk);

  return (
    <>
      <SectionTitle title="Settings" />
      <ErrorNote error={save.error} />
      {typeof everyMs === "number" ? (
        <Input
          label="Every (minutes)"
          keyboardType="number-pad"
          value={minutes}
          onChangeText={setMinutes}
          labelRight={
            <Text style={styles.muted}>
              {interval
                ? describeEvery(interval.every_ms)
                : `${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}`}
            </Text>
          }
        />
      ) : null}
      {canWorktree ? (
        <ListGroup>
          <ListRow
            icon="git-branch-outline"
            title="New Git worktree each run"
            subtitle="A branch and folder per run; if it can't be made, nothing starts"
            toggle={{ value: worktree, onChange: setWorktree }}
          />
          {worktree ? (
            <ListRow
              icon="cloud-download-outline"
              title="Fetch from origin first"
              toggle={{ value: fromOrigin, onChange: setFromOrigin }}
            />
          ) : null}
        </ListGroup>
      ) : null}
      {canWorktree && worktree ? (
        <Input
          label="Branch from"
          placeholder="The repository's default branch"
          autoCapitalize="none"
          autoCorrect={false}
          value={baseRef}
          onChangeText={setBaseRef}
          labelRight={
            refOk ? null : <Text style={styles.error}>Branch, tag or commit name only</Text>
          }
        />
      ) : null}
      <View style={styles.actions}>
        <Button
          label="Save settings"
          icon="checkmark-outline"
          disabled={!ready}
          loading={save.isPending}
          onPress={() => save.mutate()}
        />
      </View>
    </>
  );
}

/** One automation: switch it on or off, run it now, see its runs, delete it. */
export default function AutomationScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const qc = useQueryClient();
  const automation = useQuery({
    queryKey: ["automation", id],
    queryFn: () => automationApi.get(id!),
    enabled: !!id,
  });
  const runs = useQuery({
    queryKey: ["automation-runs", id],
    queryFn: () => automationApi.runs(id!),
    enabled: !!id,
    refetchInterval: 15_000,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["automations"] });
    void qc.invalidateQueries({ queryKey: ["automation", id] });
    void qc.invalidateQueries({ queryKey: ["automation-runs", id] });
  };
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => automationApi.setEnabled(id!, enabled),
    onSettled: refresh,
  });
  const run = useMutation({
    mutationFn: () => automationApi.run(id!),
    onSuccess: (r) => {
      if (r && r.status !== "started") Alert.alert(RUN_LABEL[r.status], r.detail ?? undefined);
    },
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: () => automationApi.remove(id!),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["automations"] });
      router.back();
    },
  });
  const a = automation.data;

  return (
    <Screen
      edges={["bottom"]}
      refreshing={automation.isFetching || runs.isFetching}
      onRefresh={refresh}
    >
      <Stack.Screen options={{ title: a?.name ?? "" }} />
      <ErrorNote error={automation.error ?? toggle.error ?? run.error ?? remove.error} />
      {a ? (
        <>
          <ListGroup>
            <ListRow
              title="On"
              subtitle={describeTrigger(a)}
              toggle={{
                value: a.enabled,
                onChange: (v) => toggle.mutate(v),
                busy: toggle.isPending,
              }}
            />
            <ListRow
              icon="hardware-chip-outline"
              title={AGENT_LABEL[a.agent] ?? a.agent}
              subtitle={
                a.destination === "continue" ? "Sends to an existing thread" : "Starts a new thread"
              }
              value={a.access}
            />
            {a.worktree ? (
              <ListRow icon="git-branch-outline" title={describeWorktree(a.worktree)} />
            ) : null}
            {a.webhook_url ? (
              <ListRow
                icon="copy-outline"
                title="Copy webhook URL"
                subtitle={a.webhook_url}
                onPress={() => void Clipboard.setStringAsync(a.webhook_url!)}
              />
            ) : null}
          </ListGroup>
          {a.prompt ? (
            <>
              <SectionTitle title="Prompt" />
              <Text style={styles.prompt}>{a.prompt}</Text>
            </>
          ) : null}
          <Settings key={JSON.stringify([a.id, a.config, a.worktree])} a={a} onSaved={refresh} />
          {a.trigger !== "issue" ? (
            <View style={styles.actions}>
              <Button
                label="Run now"
                icon="play-outline"
                loading={run.isPending}
                onPress={() => run.mutate()}
              />
            </View>
          ) : null}

          <SectionTitle title="Runs" />
          {runs.data && runs.data.length > 0 ? (
            <ListGroup>
              {runs.data.map((r) => {
                const thread = r.thread?.includes("~") ? r.thread : null;
                return (
                  <ListRow
                    key={r.id}
                    title={describeRun(r)}
                    subtitle={r.source}
                    chevron={!!thread}
                    onPress={
                      thread
                        ? () => router.push(`/thread/${encodeURIComponent(thread)}`)
                        : undefined
                    }
                  />
                );
              })}
            </ListGroup>
          ) : (
            <Text style={styles.muted}>{runs.isLoading ? "Loading…" : "No runs yet."}</Text>
          )}

          <View style={styles.actions}>
            <Button
              label="Delete automation"
              variant="destructive"
              loading={remove.isPending}
              onPress={() =>
                Alert.alert("Delete this automation?", "Its runs are deleted too.", [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Delete",
                    style: "destructive",
                    onPress: () => remove.mutate(),
                  },
                ])
              }
            />
          </View>
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create((theme) => ({
  prompt: { color: theme.colors.foreground, fontSize: 14, lineHeight: 20 },
  muted: { color: theme.colors.mutedForeground, fontSize: 13 },
  error: { color: theme.colors.destructive, fontSize: 13 },
  actions: { marginTop: theme.spacing.md },
}));
