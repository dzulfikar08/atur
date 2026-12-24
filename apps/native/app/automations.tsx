import "@/unistyles";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import * as WebBrowser from "expo-web-browser";

import { EmptyState, ErrorNote, ListGroup, ListRow, Screen, SectionTitle } from "@/components/ui";
import { automationApi, describeRun, describeTrigger } from "@/lib/automations";
import { SERVER_URL } from "@/lib/config";

/** The user's automations (ATUR-12); created on the web, opened here to run, switch or edit an interval and its worktree. */
export default function Automations() {
  const list = useQuery({
    queryKey: ["automations"],
    queryFn: automationApi.list,
    refetchInterval: 30_000,
  });
  const openWeb = () => void WebBrowser.openBrowserAsync(`${SERVER_URL}/automations`);

  return (
    <Screen edges={["bottom"]} refreshing={list.isFetching} onRefresh={() => void list.refetch()}>
      <ErrorNote error={list.error} />
      {list.data && list.data.length === 0 ? (
        <EmptyState
          icon="flash-outline"
          title="No automations yet"
          body="Run an agent on your computer on a schedule, from a webhook or when an issue gets a label. Create them on the web."
          action={{ label: "Open on the web", onPress: openWeb }}
        />
      ) : null}
      {list.data && list.data.length > 0 ? (
        <>
          <ListGroup>
            {list.data.map((a) => (
              <ListRow
                key={a.id}
                icon={a.enabled ? "flash-outline" : "flash-off-outline"}
                title={a.enabled ? a.name : `${a.name} (off)`}
                subtitle={a.last_run ? describeRun(a.last_run) : describeTrigger(a)}
                chevron
                onPress={() => router.push(`/automation/${encodeURIComponent(a.id)}`)}
              />
            ))}
          </ListGroup>
          <SectionTitle title="" />
          <ListGroup>
            <ListRow
              icon="open-outline"
              title="Create or edit on the web"
              chevron
              onPress={openWeb}
            />
          </ListGroup>
        </>
      ) : null}
    </Screen>
  );
}
