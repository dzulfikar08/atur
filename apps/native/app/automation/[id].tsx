import "@/unistyles";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { Alert, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import { Button, ErrorNote, ListGroup, ListRow, Screen, SectionTitle, Text } from "@/components/ui";
import { automationApi, describeRun, describeTrigger, RUN_LABEL } from "@/lib/automations";

const AGENT_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  zai: "Z.ai",
};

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
  actions: { marginTop: theme.spacing.md },
}));
