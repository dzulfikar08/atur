import "@/unistyles";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import { useMemo } from "react";
import { Pressable, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";

import { ListGroup, ListRow, Mono, SectionTitle, Text } from "@/components/ui";
import {
  DIRECT_ATTENTION_LABEL,
  directAttention,
  directSessionDetail,
  directSessionTitle,
  openableSessions,
  terminalSessions,
} from "@/lib/direct/session-meta";
import { directScreenAvailable } from "@/lib/direct/screen-route";
import { useDirect } from "@/lib/direct/use-direct";
import { useSession } from "@/lib/session";
import { threadApi, threadSessionOf } from "@/lib/thread-api";
import type { DirectSession } from "@/modules/atur-direct/src/types";

function SessionRow({ session }: { session: DirectSession }) {
  const { theme } = useUnistyles();
  const attention = directAttention(session);
  const status = attention === "shell" ? null : DIRECT_ATTENTION_LABEL[attention];
  const dot = {
    "needs-you": theme.colors.urgent,
    done: theme.colors.completed,
    working: theme.colors.started,
    idle: theme.colors.cancelled,
    shell: theme.colors.cancelled,
  }[attention];
  const detail = directSessionDetail(session);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open session ${session.id}, ${directSessionTitle(session)}${status ? `, ${status}` : ""}`}
      onPress={() =>
        router.push({ pathname: "/direct-pane/[sessionId]", params: { sessionId: session.id } })
      }
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={[styles.dot, { backgroundColor: dot }]} />
      <View style={styles.body}>
        <Text style={styles.title} numberOfLines={1}>
          {directSessionTitle(session)}
        </Text>
        {detail ? <Mono numberOfLines={1}>{detail}</Mono> : null}
      </View>
      {status ? (
        <Text style={[styles.status, attention !== "idle" && { color: dot }]}>{status}</Text>
      ) : null}
    </Pressable>
  );
}

/**
 * The Panes tab's Direct section: terminals on the paired computer, listed by the computer
 * itself, shown while connected. Each opens `/direct-pane/<id>`, a route that needs no account.
 * `screenRow` (the Direct area) adds the computer's desktop, `/direct-screen`, when its server
 * offers screen sharing.
 */
export function DirectSessionsSection({ screenRow = false }: { screenRow?: boolean }) {
  const direct = useDirect();
  const threadSessions = useThreadSessions(direct.state === "connected");
  if (direct.state !== "connected") return null;
  const sessions = terminalSessions(openableSessions(direct.sessions), threadSessions);

  return (
    <>
      <SectionTitle title={direct.serverName ? `Direct · ${direct.serverName}` : "Direct"} />
      {screenRow && directScreenAvailable(direct) ? (
        <ListGroup>
          <ListRow
            icon="desktop-outline"
            title="Screen"
            subtitle="View and control this computer's desktop"
            chevron
            accessibilityLabel="Open the computer's screen"
            onPress={() => router.push("/direct-screen")}
          />
        </ListGroup>
      ) : null}
      {sessions.length === 0 ? (
        <Text style={styles.empty}>No terminals open on this computer.</Text>
      ) : (
        <ListGroup>
          {sessions.map((session) => (
            <SessionRow key={session.id} session={session} />
          ))}
        </ListGroup>
      )}
    </>
  );
}

/**
 * The bare session ids of the account's agent threads (the same list the Threads section polls),
 * so the computer's thread sessions aren't listed as terminals. Empty when signed out.
 */
function useThreadSessions(enabled: boolean): ReadonlySet<string> {
  const { status } = useSession();
  const list = useQuery({
    queryKey: ["threads"],
    queryFn: threadApi.list,
    enabled: enabled && status === "authed",
    staleTime: 20_000,
    retry: 1,
  });
  return useMemo(
    () => new Set((list.data?.threads ?? []).map((thread) => threadSessionOf(thread.id))),
    [list.data],
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing.md,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.md,
  },
  pressed: { backgroundColor: theme.colors.surfaceHover },
  dot: { width: 10, height: 10, borderRadius: 5 },
  body: { flex: 1, gap: 2 },
  title: { fontSize: theme.fontSize.base, fontFamily: theme.fonts.bold },
  status: {
    fontSize: theme.fontSize.xs,
    fontFamily: theme.fonts.mono,
    color: theme.colors.mutedForeground,
  },
  empty: { fontSize: theme.fontSize.sm, color: theme.colors.mutedForeground },
}));
