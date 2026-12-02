import { request } from "@/lib/api";
import {
  parseCreated,
  parseHistory,
  parseThreadList,
  type NewThread,
  type ThreadDecision,
  type ThreadHistory,
  type ThreadList,
  type ThreadSummary,
} from "@/lib/thread-wire";

export * from "@/lib/thread-wire";

/** History pages ask for this many records (the bridge caps `max` at 512). */
export const HISTORY_PAGE = 200;

// Thread ids carry the machine prefix ("<machine>~<session>", the pane id helpers' separator), so they are
// encoded as one path segment.
const base = (id: string) => `/api/threads/${encodeURIComponent(id)}`;

/** Where a thread's image is read: the WebP, or its thumbnail of at most 480 pixels a side. */
export function threadImagePath(id: string, hash: string, thumbnail: boolean): string {
  return `${base(id)}/images/${hash}${thumbnail ? "?thumbnail=1" : ""}`;
}

/** The Worker's agent-thread endpoints (ATUR-9 contract, "Worker" section). */
export const threadApi = {
  list: async (): Promise<ThreadList> => parseThreadList(await request<unknown>("/api/threads")),

  create: async (body: NewThread): Promise<ThreadSummary> => {
    const thread = parseCreated(await request<unknown>("/api/threads", { method: "POST", body }));
    if (!thread) throw new Error("The server didn't return the new thread.");
    return thread;
  },

  history: async (
    id: string,
    before?: number,
    max: number = HISTORY_PAGE,
  ): Promise<ThreadHistory> => {
    const query = new URLSearchParams();
    query.set("max", String(max));
    if (before !== undefined) query.set("before", String(before));
    return parseHistory(await request<unknown>(`${base(id)}/history?${query.toString()}`));
  },

  prompt: (id: string, text: string) =>
    request<{ ok: true }>(`${base(id)}/prompt`, { method: "POST", body: { text } }),

  /** Link the thread to an Atur issue (uuid), or unlink it with null (ATUR-11). */
  link: (id: string, issue: string | null) =>
    request<{ ok: true }>(`${base(id)}/link`, { method: "POST", body: { issue } }),

  interrupt: (id: string) => request<{ ok: true }>(`${base(id)}/interrupt`, { method: "POST" }),

  answer: (id: string, approval: string, decision: ThreadDecision) =>
    request<{ ok: true }>(`${base(id)}/answer`, {
      method: "POST",
      body: { approval, decision },
    }),
};
