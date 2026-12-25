import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { openAuthedSocket } from "@/lib/socket";
import { threadApi } from "@/lib/thread-api";
import { ThreadStreamSession, type ThreadStreamStatus } from "@/lib/thread-stream-state";
import type { ThreadEntry } from "@/lib/thread-transcript";
import {
  parseFrame,
  type ThreadApproval,
  type ThreadBackground,
  type ThreadCheckpoint,
  type ThreadHeld,
  type ThreadInfo,
  type ThreadLink,
  type ThreadPullRequest,
  type ThreadQuestionRequest,
  type ThreadQueue,
  type ThreadSettings,
  type ThreadState,
} from "@/lib/thread-wire";

export type { ThreadStreamStatus } from "@/lib/thread-stream-state";

const PING_INTERVAL_MS = 30_000;
/** Records arrive per delta; renders are coalesced to at most one per this many ms. */
const RENDER_EVERY_MS = 60;

export interface ThreadStream {
  status: ThreadStreamStatus;
  /** From the last `opened` frame; null until the first one. */
  info: ThreadInfo | null;
  entries: readonly ThreadEntry[];
  /** Approvals waiting for an answer, oldest first. */
  pending: readonly ThreadApproval[];
  state: ThreadState | null;
  title: string | null;
  /** The terminal session the conversation was handed to (no prompts meanwhile). */
  terminal: string | null;
  /** The issue the thread works on. */
  link: ThreadLink | null;
  /** Questions waiting for an answer, oldest first. */
  questions: readonly ThreadQuestionRequest[];
  /** Prompts waiting for the running turn. */
  queue: ThreadQueue;
  background: ThreadBackground;
  held: ThreadHeld | null;
  /** null from an older bridge. */
  settings: ThreadSettings | null;
  pullRequests: readonly ThreadPullRequest[];
  /** What the checkpoint of the prompt with this seq allows. */
  checkpoint: (prompt: number) => ThreadCheckpoint | null;
  /** The last `error` frame, cleared by the next `opened`. */
  error: string | null;
  closedReason: string | null;
  /** Older records exist on the server than the first one held. */
  moreBefore: boolean;
  loadingOlder: boolean;
  olderError: string | null;
  loadOlder: () => void;
  /** Index of an approval's entry in `entries`, or -1. */
  approvalIndex: (id: string) => number;
  /** Reconnect now (after `unreachable` or `closed`), resuming after the last record held. */
  retry: () => void;
}

/**
 * A thread's live stream over WS /api/threads/stream (ATUR-9). The first
 * `opened` frame carries the latest records and the thread's state; later
 * `records` frames extend it. A dropped socket (including the bridge's
 * `error` + close 1011 when it loses its server) reconnects with backoff and
 * `after=<last seq>`; `restart` in the answer rebuilds records merged away
 * meanwhile. A `closed` frame is final until `retry`. The rules live in
 * lib/thread-stream-state.ts.
 */
export function useThreadStream(threadId: string): ThreadStream {
  const session = useMemo(() => new ThreadStreamSession(threadId), [threadId]);
  const [, setVersion] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const loadingRef = useRef(false);
  const renderTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const render = useCallback(() => {
    clearTimeout(renderTimer.current);
    renderTimer.current = undefined;
    setVersion((v) => v + 1);
  }, []);
  const renderSoon = useCallback(() => {
    if (renderTimer.current === undefined)
      renderTimer.current = setTimeout(render, RENDER_EVERY_MS);
  }, [render]);

  useEffect(() => () => clearTimeout(renderTimer.current), [session]);

  const retry = useCallback(() => setRetryKey((k) => k + 1), []);

  useEffect(() => {
    if (!threadId) return;
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let ws: WebSocket | null = null;

    const stopPing = () => {
      clearInterval(pingTimer);
      pingTimer = undefined;
    };

    const connect = () => {
      if (disposed) return;
      const socket = openAuthedSocket(session.connect());
      ws = socket;
      render();

      socket.onopen = () => {
        if (disposed) {
          socket.close();
          return;
        }
        stopPing();
        pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
        }, PING_INTERVAL_MS);
      };

      socket.onmessage = (event) => {
        if (disposed || typeof event.data !== "string") return;
        const frame = parseFrame(event.data);
        if (!frame) return;
        const hint = session.frame(frame);
        if (hint === "now") render();
        else if (hint === "soon") renderSoon();
      };

      socket.onclose = () => {
        stopPing();
        if (disposed) return;
        const delay = session.socketClosed();
        if (delay !== null) reconnectTimer = setTimeout(connect, delay);
        render();
      };
    };

    session.start();
    connect();

    return () => {
      disposed = true;
      clearTimeout(reconnectTimer);
      stopPing();
      ws?.close(1000, "unmount");
    };
  }, [threadId, session, retryKey, render, renderSoon]);

  const loadOlder = useCallback(() => {
    const first = session.transcript.firstSeq;
    if (loadingRef.current || !session.moreBefore || first === null) return;
    loadingRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    threadApi
      .history(threadId, first)
      .then((page) => {
        session.older(page);
        render();
      })
      .catch((e: unknown) => setOlderError(e instanceof Error ? e.message : "Couldn't load more."))
      .finally(() => {
        loadingRef.current = false;
        setLoadingOlder(false);
      });
  }, [threadId, session, render]);

  const approvalIndex = useCallback(
    (id: string) => session.transcript.approvalIndex(id),
    [session],
  );
  const checkpoint = useCallback(
    (prompt: number) => session.transcript.checkpoint(prompt),
    [session],
  );

  const { transcript, info } = session;
  return {
    status: session.status,
    info,
    entries: transcript.entries,
    pending: transcript.pending,
    state: transcript.state ?? info?.state ?? null,
    title: transcript.title ?? (info?.title || null),
    terminal: transcript.terminal,
    link: transcript.link,
    questions: transcript.questions,
    queue: transcript.queue,
    background: transcript.background,
    held: transcript.held,
    settings: transcript.settings,
    pullRequests: transcript.pullRequests,
    checkpoint,
    error: session.error,
    closedReason: session.closedReason,
    moreBefore: session.moreBefore,
    loadingOlder,
    olderError,
    loadOlder,
    approvalIndex,
    retry,
  };
}
