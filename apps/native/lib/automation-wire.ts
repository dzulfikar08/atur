import { timeAgo } from "@/lib/format";

// Automations (ATUR-12) on the wire: parsing and the words the screens show.

export type AutomationTrigger = "schedule" | "webhook" | "issue";
export type RunStatus = "running" | "started" | "missed" | "failed" | "filtered" | "throttled";

export interface AutomationRun {
  id: string;
  source: string;
  status: RunStatus;
  /** `<machine>~<session>` of the thread started or prompted. */
  thread: string | null;
  detail: string | null;
  created_at: number;
}

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  config: Record<string, unknown>;
  machine: string;
  destination: "new" | "continue";
  agent: string;
  access: string;
  prompt: string;
  next_run_at: number | null;
  webhook_url: string | null;
  last_run: AutomationRun | null;
}

const RUN_STATUSES: RunStatus[] = [
  "running",
  "started",
  "missed",
  "failed",
  "filtered",
  "throttled",
];
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function parseRun(v: unknown): AutomationRun | null {
  if (!isRecord(v) || typeof v.id !== "string") return null;
  const status = RUN_STATUSES.includes(v.status as RunStatus) ? (v.status as RunStatus) : "failed";
  return {
    id: v.id,
    source: str(v.source) ?? "",
    status,
    thread: str(v.thread),
    detail: str(v.detail),
    created_at: num(v.created_at) ?? 0,
  };
}

export function parseAutomation(v: unknown): Automation | null {
  if (!isRecord(v) || typeof v.id !== "string") return null;
  const trigger = v.trigger === "webhook" || v.trigger === "issue" ? v.trigger : "schedule";
  return {
    id: v.id,
    name: str(v.name) ?? "Automation",
    enabled: v.enabled === true,
    trigger,
    config: isRecord(v.config) ? v.config : {},
    machine: str(v.machine) ?? "",
    destination: v.destination === "continue" ? "continue" : "new",
    agent: str(v.agent) ?? "",
    access: str(v.access) ?? "ask",
    prompt: str(v.prompt) ?? "",
    next_run_at: num(v.next_run_at),
    webhook_url: str(v.webhook_url),
    last_run: parseRun(v.last_run),
  };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "09:00 weekdays (Asia/Jakarta)", "Webhook: pull_request", … */
export function describeTrigger(a: Automation): string {
  const c = a.config;
  if (a.trigger === "schedule") {
    if (c.kind === "once") {
      const at = num(c.at);
      return at ? `Once, ${new Date(at).toLocaleString()}` : "Once";
    }
    const days = Array.isArray(c.days)
      ? c.days.filter((d): d is number => typeof d === "number")
      : [];
    const which =
      days.length === 7
        ? "every day"
        : days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))
          ? "weekdays"
          : days.map((d) => DAYS[d] ?? "?").join(", ");
    return `${str(c.time) ?? "?"} ${which} (${str(c.timezone) ?? "UTC"})`;
  }
  if (a.trigger === "webhook") {
    const events = Array.isArray(c.events) ? c.events.filter((e) => typeof e === "string") : [];
    return events.length > 0 ? `Webhook: ${events.join(", ")}` : "Webhook: any event";
  }
  return "When an issue gets its label";
}

export const RUN_LABEL: Record<RunStatus, string> = {
  running: "Running",
  started: "Started",
  missed: "Missed",
  failed: "Failed",
  filtered: "Filtered",
  throttled: "Throttled",
};

export function describeRun(run: AutomationRun): string {
  const when = timeAgo(new Date(run.created_at).toISOString());
  return `${RUN_LABEL[run.status]} ${when}${run.detail ? `: ${run.detail}` : ""}`;
}
