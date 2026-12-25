import type { DirectLink, DirectManager } from "@/lib/direct/manager";
import { isThreadRefusal, THREAD_SESSION_TEXT } from "@/lib/direct/session-meta";
import { DirectError, type DirectEvent } from "@/modules/atur-direct/src/types";

// One open terminal pane on the direct road: attaches the session on the manager's live
// connection, turns the core's events into the callbacks the pane screen already handles for the
// bridge, and attaches again whenever the manager reconnects (a new connection object), so the
// screen never remounts.

export interface DirectPaneHandlers {
  /** Every (re)attach starts with one; direct input needs no claim, so the keyboard is ours. */
  onHello?: (pane: { cols: number; rows: number; keyboard: boolean }) => void;
  onSnapshot?: (ansi: string) => void;
  onDiff?: (rows: [number, string][]) => void;
  onHistory?: (rows: string[], visible?: number, prompts?: number[]) => void;
  /** A `requestHistory` was answered with an error: its reply is never coming. */
  onHistoryFailed?: () => void;
  onGeometry?: (size: { cols: number; rows: number }) => void;
  onError?: (message: string) => void;
  /** The computer accepted the attach (also after every reconnect). */
  onAttached?: () => void;
  /** The connection dropped; the manager is trying to get it back. */
  onLost?: () => void;
  /** The computer refused the attach (the session is gone, say). Not raised for a dropped link. */
  onFailed?: (message: string) => void;
  /** The session ended. */
  onExit?: () => void;
}

export interface DirectPaneSize {
  cols: number;
  rows: number;
}

export interface DirectPaneHandle {
  sendInput(data: string): boolean;
  sendPaste(text: string, submit: boolean): boolean;
  /** The last `lines` rows with scrollback, answered through `onHistory`. */
  requestHistory(lines: number): void;
  /**
   * Tells the computer the grid of this view, and what a later reattach asks for. Only a grid it
   * was not told yet is sent: attaching, focus and redraws repeat the last one. The session takes
   * the size once this phone is the one typing; until then the phone shows the size it has.
   */
  requestResize(cols: number, rows: number): void;
  /** Nothing to claim on the direct road. */
  claimKeyboard(): void;
  close(): void;
}

const noop = () => {};

export function openDirectPane(
  manager: Pick<DirectManager, "subscribe" | "getSnapshot">,
  sessionId: string,
  handlers: DirectPaneHandlers,
  size: DirectPaneSize,
): DirectPaneHandle {
  let closed = false;
  let current: DirectLink | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  let grid = { ...size };
  /** The grid the computer was last told on the current connection. */
  let told = { ...size };

  const detach = () => {
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    const link = current;
    current = null;
    if (link && !link.isClosed) void link.detach(sessionId).catch(noop);
  };

  const onEvent = (link: DirectLink, event: DirectEvent) => {
    if (closed || link !== current) return;
    if ("session" in event && event.session !== sessionId) return;
    switch (event.t) {
      case "hello":
        handlers.onHello?.({ cols: event.cols, rows: event.rows, keyboard: true });
        break;
      case "snapshot":
        handlers.onSnapshot?.(event.ansi);
        break;
      case "diff":
        if (event.rows.length > 0) handlers.onDiff?.(event.rows);
        break;
      case "geometry":
        handlers.onGeometry?.({ cols: event.cols, rows: event.rows });
        break;
      case "ended":
        handlers.onExit?.();
        break;
    }
  };

  const attach = (link: DirectLink) => {
    current = link;
    told = { ...grid };
    // Before attaching: the hello and the first snapshot can beat the answer.
    unsubscribeEvents = link.subscribe((event) => onEvent(link, event));
    link
      .attach(sessionId, grid.cols, grid.rows)
      .then(() => {
        if (!closed && link === current) handlers.onAttached?.();
      })
      .catch((error: unknown) => {
        if (closed || link !== current) return;
        // A dropped link is the manager's to report (through its snapshot), not an attach failure.
        if (error instanceof DirectError && error.code === "Disconnected") return;
        const reason = error instanceof DirectError ? error.reason || error.code : "attach failed";
        // The computer refuses to attach an agent thread as a terminal: say where it opens.
        handlers.onFailed?.(isThreadRefusal(reason) ? THREAD_SESSION_TEXT : reason);
      });
  };

  const sync = () => {
    if (closed) return;
    const link = manager.getSnapshot().connection;
    if (link === current) return;
    const hadLink = current !== null;
    detach();
    if (link) attach(link);
    else if (hadLink) handlers.onLost?.();
  };

  const unsubscribeManager = manager.subscribe(sync);
  sync();

  return {
    sendInput: (data) => current?.input(sessionId, data) ?? false,
    sendPaste: (text, submit) => current?.paste(sessionId, text, submit) ?? false,
    requestHistory(lines) {
      const link = current;
      if (!link) return;
      link
        .history(sessionId, lines)
        .then((reply) => {
          if (!closed && link === current)
            handlers.onHistory?.(reply.rows, reply.visible, reply.prompts);
        })
        .catch(() => {
          if (!closed && link === current) handlers.onHistoryFailed?.();
        });
    },
    requestResize(cols, rows) {
      grid = { cols, rows };
      if (!current || (told.cols === cols && told.rows === rows)) return;
      if (current.resize(sessionId, cols, rows)) told = { cols, rows };
    },
    claimKeyboard: noop,
    close() {
      if (closed) return;
      unsubscribeManager();
      detach();
      closed = true;
    },
  };
}
