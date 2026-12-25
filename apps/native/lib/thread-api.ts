import { request } from "@/lib/api";
import {
  parseCreated,
  parseHistory,
  parseThreadList,
  type NewThread,
  type QuestionAnswer,
  type ThreadAccess,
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

  /** `steer` sends it into the running turn instead of queueing it behind. */
  prompt: (id: string, text: string, steer = false) =>
    request<{ ok: true }>(`${base(id)}/prompt`, {
      method: "POST",
      // An older bridge doesn't know `steer`: leave it out unless asked.
      body: steer ? { text, steer: true } : { text },
    }),

  /** Answers a question request (one answer per question, in order), or declines it with null. */
  question: (id: string, question: string, answers: QuestionAnswer[] | null) =>
    request<{ ok: true }>(`${base(id)}/question`, {
      method: "POST",
      body: { question, answers },
    }),

  /** Removes a queued prompt or sends it now (into the running turn). */
  queue: (id: string, prompt: string, action: "remove" | "sendNow") =>
    request<{ ok: true }>(`${base(id)}/queue`, { method: "POST", body: { id: prompt, action } }),

  /** Lets in what other threads sent to a held thread. */
  resume: (id: string) => request<{ ok: true }>(`${base(id)}/resume`, { method: "POST", body: {} }),

  /** Goes back to before the prompt with seq `prompt`; `restoreFiles` puts its files back too. */
  rewind: (id: string, prompt: number, restoreFiles: boolean) =>
    request<{ ok: true }>(`${base(id)}/rewind`, {
      method: "POST",
      body: restoreFiles ? { prompt, restore_files: true } : { prompt },
    }),

  /** Changes some of the thread's settings; the bridge merges them over the current ones. */
  settings: (
    id: string,
    change: {
      model?: string | null;
      effort?: string | null;
      fast?: boolean;
      access?: ThreadAccess;
      plan?: boolean;
    },
  ) => request<{ ok: true }>(`${base(id)}/settings`, { method: "POST", body: change }),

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
