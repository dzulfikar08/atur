import { request } from "@/lib/api";
import {
  parseAutomation,
  parseRun,
  type Automation,
  type AutomationRun,
  type AutomationWorktree,
} from "@/lib/automation-wire";

export * from "@/lib/automation-wire";

// Automations (ATUR-12): the phone lists them, shows their runs, switches them
// on and off, runs them now, deletes them, and edits an interval's period and
// the worktree setting. They are created on the web.

const base = (id: string) => `/api/me/automations/${encodeURIComponent(id)}`;

export const automationApi = {
  list: async (): Promise<Automation[]> => {
    const body = await request<{ automations?: unknown }>("/api/me/automations");
    return (Array.isArray(body.automations) ? body.automations : [])
      .map(parseAutomation)
      .filter((a): a is Automation => a !== null);
  },
  get: async (id: string): Promise<Automation> => {
    const body = await request<{ automation?: unknown }>(base(id));
    const a = parseAutomation(body.automation);
    if (!a) throw new Error("The server didn't return the automation.");
    return a;
  },
  runs: async (id: string): Promise<AutomationRun[]> => {
    const body = await request<{ runs?: unknown }>(`${base(id)}/runs`);
    return (Array.isArray(body.runs) ? body.runs : [])
      .map(parseRun)
      .filter((r): r is AutomationRun => r !== null);
  },
  setEnabled: (id: string, enabled: boolean) =>
    request<unknown>(base(id), { method: "PATCH", body: { enabled } }),
  /** Only the fields given change; `worktree: null` turns it off. */
  update: (
    id: string,
    patch: {
      config?: { kind: "interval"; every_ms: number };
      worktree?: AutomationWorktree | null;
    },
  ) => request<unknown>(base(id), { method: "PATCH", body: patch }),
  run: async (id: string): Promise<AutomationRun | null> => {
    const body = await request<{ run?: unknown }>(`${base(id)}/run`, {
      method: "POST",
    });
    return parseRun(body.run);
  },
  remove: (id: string) => request<unknown>(base(id), { method: "DELETE" }),
};
