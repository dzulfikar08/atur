// The state of one thread's live stream, without React or sockets so bun can
// test it: what each frame and each socket close does, and where to reconnect.
// lib/thread-stream.ts drives it from a WebSocket and renders from it.

import { ThreadTranscript } from "@/lib/thread-transcript";
import {
  threadStreamPath,
  type ThreadFrame,
  type ThreadHistory,
  type ThreadInfo,
} from "@/lib/thread-wire";

// Same reconnect policy as the pane streams (lib/pane-streams.ts).
export const MAX_ATTEMPTS = 5;
export const MAX_BACKOFF_MS = 15_000;

export type ThreadStreamStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unreachable"
  /** The bridge ended the stream (`closed`); `closedReason` says why, empty for a normal end. */
  | "closed";

/** How soon the screen should show a frame's effect. */
export type RenderHint = "now" | "soon" | "none";

export class ThreadStreamSession {
  readonly transcript = new ThreadTranscript();
  status: ThreadStreamStatus = "connecting";
  /** From the last `opened` frame; null until the first one. */
  info: ThreadInfo | null = null;
  /** The last `error` frame, cleared by the next `opened`. */
  error: string | null = null;
  closedReason: string | null = null;
  /** Older records exist on the server than the first one held. */
  moreBefore = false;
  /** Failed connections since the last `opened`. */
  private attempts = 0;
  /** A `closed` frame arrived: the socket closing after it is no reason to reconnect. */
  private ended = false;

  constructor(readonly threadId: string) {}

  /** A (re)start of the connection cycle: the user's retry, or the screen mounting. */
  start(): void {
    this.attempts = 0;
    this.ended = false;
    this.error = null;
    this.closedReason = null;
  }

  /** Opening a socket: its path resumes after the last record held. */
  connect(): string {
    const after = this.transcript.lastSeq;
    this.status = this.attempts === 0 && after === 0 ? "connecting" : "reconnecting";
    return threadStreamPath(this.threadId, after || null);
  }

  frame(frame: ThreadFrame): RenderHint {
    switch (frame.type) {
      case "opened": {
        // Only an `opened` proves the thread is reachable: errors before it keep backing off.
        this.attempts = 0;
        const t = this.transcript;
        const fresh = t.lastSeq === 0;
        if (frame.restart !== null) t.restart(frame.restart);
        t.apply(frame.records);
        t.setSnapshot(frame.info);
        // On a resume the frame's moreBefore is about the resumed tail, not the top.
        if (fresh || t.firstSeq === null) this.moreBefore = frame.moreBefore;
        this.info = frame.info;
        this.error = null;
        this.closedReason = null;
        this.status = "connected";
        return "now";
      }
      case "records":
        this.transcript.apply(frame.records);
        return "soon";
      case "closed":
        this.ended = true;
        this.closedReason = frame.reason;
        this.status = "closed";
        return "now";
      case "error":
        // The bridge closes the socket after this one when it lost its server; the close reconnects.
        this.error = frame.message;
        return "now";
      case "pong":
        return "none";
    }
  }

  /** The socket closed: ms until the next attempt, or null when it stays down. */
  socketClosed(): number | null {
    if (this.ended) return null;
    if (this.attempts + 1 >= MAX_ATTEMPTS) {
      this.status = "unreachable";
      return null;
    }
    const delay = Math.min(1000 * 2 ** this.attempts, MAX_BACKOFF_MS);
    this.attempts += 1;
    this.status = "reconnecting";
    return delay;
  }

  /** A history page arrived (the reply to "Show earlier"). */
  older(page: ThreadHistory): void {
    this.transcript.prepend(page.records);
    // An empty page means there is nothing older after all.
    this.moreBefore = page.moreBefore && page.records.length > 0;
  }
}
