import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  ApiError,
  api,
  type AgentThreadAccess,
  type AgentThreadMachine,
  type Automation,
  type AutomationInput,
  type AutomationIssueConfig,
  type AutomationRun,
  type AutomationScheduleConfig,
  type AutomationTrigger,
  type AutomationWebhookConfig,
} from "@/lib/api";
import { Copy, Plus } from "@/lib/icons";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// Automations (ATUR-12): prompts that run on one of your machines on a
// schedule, a signed webhook or an issue reaching a state with a label.

const AGENT_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  zai: "Z.ai",
};
const ACCESS: { value: AgentThreadAccess; label: string; hint: string }[] = [
  {
    value: "ask",
    label: "Ask first",
    hint: "The agent asks before changing files or running commands.",
  },
  {
    value: "edits",
    label: "Edit files",
    hint: "The agent edits files on its own and asks before commands.",
  },
  {
    value: "full",
    label: "Full access",
    hint: "The agent edits and runs commands without asking.",
  },
];
const TRIGGER_LABEL: Record<AutomationTrigger, string> = {
  schedule: "Schedule",
  webhook: "Webhook",
  issue: "Issue",
};
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HOME = "__home__";
const STATUS_LABEL: Record<AutomationRun["status"], string> = {
  running: "Running",
  started: "Started",
  missed: "Missed",
  failed: "Failed",
  filtered: "Filtered",
  throttled: "Throttled",
};

function errorText(err: unknown, fallback = "Something went wrong. Try again."): string {
  if (err instanceof ApiError) {
    try {
      const body = JSON.parse(err.message) as {
        error?: string;
        message?: string;
      };
      return body.error ?? body.message ?? fallback;
    } catch {
      if (err.message && err.message.length < 300) return err.message;
    }
  }
  return fallback;
}

function copy(text: string, what: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(`${what} copied`),
    () => toast.error("Could not copy. Select the text and copy it by hand."),
  );
}

const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const MINUTE_MS = 60_000;
const UNIT_MS = { minutes: MINUTE_MS, hours: 60 * MINUTE_MS, days: 24 * 60 * MINUTE_MS };
type IntervalUnit = keyof typeof UNIT_MS;
/** The server's bounds for an interval: 5 minutes to 30 days, whole minutes. */
const MIN_INTERVAL_MS = 5 * MINUTE_MS;
const MAX_INTERVAL_MS = 30 * UNIT_MS.days;

/** "every 3 hours", "every 90 minutes" */
export function describeEvery(ms: number): string {
  for (const unit of ["days", "hours", "minutes"] as const) {
    if (ms % UNIT_MS[unit] === 0) {
      const n = ms / UNIT_MS[unit];
      return `every ${n === 1 ? unit.slice(0, -1) : `${n} ${unit}`}`;
    }
  }
  return `every ${Math.round(ms / MINUTE_MS)} minutes`;
}

/** The largest unit that divides `ms` evenly, for the form. */
function everyOf(ms: number): { every: string; unit: IntervalUnit } {
  for (const unit of ["days", "hours", "minutes"] as const) {
    if (ms % UNIT_MS[unit] === 0) return { every: String(ms / UNIT_MS[unit]), unit };
  }
  return { every: String(Math.round(ms / MINUTE_MS)), unit: "minutes" };
}

/** Same rule as the server: a branch, tag or commit; no leading dash or shell characters. */
export function validBaseRef(ref: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) &&
    !ref.includes("..") &&
    !ref.includes("//") &&
    !ref.endsWith("/") &&
    !ref.endsWith(".") &&
    !ref.endsWith(".lock")
  );
}

/** "new worktree each run from origin/main" */
export function worktreeText(w: { base_ref: string | null; from_origin: boolean }): string {
  const from = w.base_ref
    ? `${w.from_origin ? "origin/" : ""}${w.base_ref.replace(/^origin\//, "")}`
    : w.from_origin
      ? "origin's default branch"
      : "the default branch";
  return `new worktree each run from ${from}`;
}

function describeTrigger(a: Automation): string {
  if (a.trigger === "schedule") {
    const c = a.config as AutomationScheduleConfig;
    if (c.kind === "once") return `Once, ${new Date(c.at).toLocaleString()}`;
    if (c.kind === "interval") {
      const every = describeEvery(c.every_ms);
      return every.charAt(0).toUpperCase() + every.slice(1);
    }
    const days =
      c.days.length === 7
        ? "every day"
        : c.days.length === 5 && [1, 2, 3, 4, 5].every((d) => c.days.includes(d))
          ? "weekdays"
          : c.days.map((d) => DAYS[d]).join(", ");
    return `${c.time} ${days} (${c.timezone})`;
  }
  if (a.trigger === "webhook") {
    const c = a.config as AutomationWebhookConfig;
    return c.events.length > 0 ? `Webhook: ${c.events.join(", ")}` : "Webhook: any event";
  }
  return "When an issue arrives with the label";
}

function runText(run: AutomationRun): string {
  const when = formatDistanceToNow(new Date(run.created_at), {
    addSuffix: true,
  });
  return `${STATUS_LABEL[run.status]} ${when}${run.detail ? `: ${run.detail}` : ""}`;
}

/** Shown once, after creating a webhook automation or rotating its secret. */
function WebhookSecret({
  url,
  secret,
  onDone,
}: {
  url: string;
  secret: string;
  onDone: () => void;
}) {
  return (
    <Card className="border-primary/40">
      <CardHeader>
        <CardTitle className="text-base">Webhook secret</CardTitle>
        <CardDescription>
          In GitHub: Settings → Webhooks → Add webhook. Payload URL is the URL below, content type
          application/json, and the secret is this one. It is shown once; if you lose it, make a new
          one.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
          <code>
            {url}
            {"\n"}
            {secret}
          </code>
        </pre>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => copy(url, "URL")}>
            <Copy className="mr-1 h-4 w-4" /> Copy URL
          </Button>
          <Button variant="outline" size="sm" onClick={() => copy(secret, "Secret")}>
            <Copy className="mr-1 h-4 w-4" /> Copy secret
          </Button>
          <Button size="sm" onClick={onDone}>
            Done
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function Runs({ id }: { id: string }) {
  const runs = useQuery({
    queryKey: ["automation-runs", id],
    queryFn: () => api.listAutomationRuns(id),
    refetchInterval: 15_000,
  });
  if (runs.isLoading) return <p className="text-xs text-muted-foreground">Loading runs…</p>;
  if (!runs.data?.length) return <p className="text-xs text-muted-foreground">No runs yet.</p>;
  return (
    <ul className="space-y-1" aria-label="Runs">
      {runs.data.map((r) => (
        <li key={r.id} className="flex gap-2 text-xs">
          <span
            className={cn(
              "mt-1 h-2 w-2 shrink-0 rounded-full",
              r.status === "started"
                ? "bg-[var(--state-green)]"
                : r.status === "failed" || r.status === "missed"
                  ? "bg-destructive"
                  : "bg-muted-foreground/40",
            )}
          />
          <span className="min-w-0 break-words">
            <span className="text-muted-foreground">{r.source}</span> · {runText(r)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function AutomationRow({
  automation,
  machineName,
  onEdit,
  onSecret,
}: {
  automation: Automation;
  machineName: string;
  onEdit: () => void;
  onSecret: (secret: string) => void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["automations"] });
    void qc.invalidateQueries({ queryKey: ["automation-runs", automation.id] });
  };
  const toggle = useMutation({
    mutationFn: () => api.updateAutomation(automation.id, { enabled: !automation.enabled }),
    onSuccess: refresh,
    onError: (err) => toast.error(errorText(err)),
  });
  const run = useMutation({
    mutationFn: () => api.runAutomation(automation.id),
    onSuccess: (res) => {
      refresh();
      setOpen(true);
      if (res.run?.status === "started") toast.success("Started");
      else if (res.run) toast.error(runText(res.run));
    },
    onError: (err) => toast.error(errorText(err)),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteAutomation(automation.id),
    onSuccess: refresh,
    onError: (err) => toast.error(errorText(err)),
  });
  const rotate = useMutation({
    mutationFn: () => api.rotateAutomationSecret(automation.id),
    onSuccess: onSecret,
    onError: (err) => toast.error(errorText(err)),
  });
  const next =
    automation.enabled && automation.next_run_at
      ? `next ${formatDistanceToNow(new Date(automation.next_run_at), { addSuffix: true })}`
      : null;
  const detail = [
    describeTrigger(automation),
    machineName,
    AGENT_LABEL[automation.agent] ?? automation.agent,
    automation.destination === "continue" ? "continues a thread" : null,
    automation.worktree ? worktreeText(automation.worktree) : null,
    next,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="space-y-2 rounded-md border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p
            className={cn(
              "truncate text-sm font-medium",
              !automation.enabled && "text-muted-foreground",
            )}
          >
            {automation.name}
            {automation.enabled ? "" : " (off)"}
          </p>
          <p className="truncate text-xs text-muted-foreground">{detail}</p>
          {automation.last_run ? (
            <p className="truncate text-xs text-muted-foreground">
              Last: {runText(automation.last_run)}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {automation.trigger !== "issue" ? (
            <Button
              variant="outline"
              size="sm"
              disabled={run.isPending}
              onClick={() => run.mutate()}
            >
              {run.isPending ? "Running…" : "Run now"}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            disabled={toggle.isPending}
            onClick={() => toggle.mutate()}
          >
            {automation.enabled ? "Turn off" : "Turn on"}
          </Button>
          <Button variant="outline" size="sm" onClick={onEdit}>
            Edit
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? "Hide runs" : "Runs"}
          </Button>
        </div>
      </div>
      {automation.webhook_url ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5">
            {automation.webhook_url}
          </code>
          <Button variant="ghost" size="sm" onClick={() => copy(automation.webhook_url!, "URL")}>
            <Copy className="mr-1 h-3.5 w-3.5" /> Copy
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={rotate.isPending}
            onClick={() => rotate.mutate()}
          >
            New secret
          </Button>
        </div>
      ) : null}
      {open ? (
        <div className="space-y-2 border-t pt-2">
          <Runs id={automation.id} />
          {confirming ? (
            <div className="flex items-center gap-2">
              <Button
                variant="destructive"
                size="sm"
                disabled={remove.isPending}
                onClick={() => remove.mutate()}
              >
                Delete
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
              Delete automation
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

interface Draft {
  name: string;
  trigger: AutomationTrigger;
  machine: string | null;
  agent: string | null;
  access: AgentThreadAccess;
  project: string;
  destination: "new" | "continue";
  thread: string | null;
  prompt: string;
  scheduleKind: "daily" | "once" | "interval";
  /** Interval: how many `everyUnit`s. */
  every: string;
  everyUnit: IntervalUnit;
  /** Interval: `datetime-local` of the first run; "" = one period from now (or, when editing, keep the phase). */
  firstRun: string;
  /** Run in a new Git worktree each time (new threads in a project only). */
  worktree: boolean;
  baseRef: string;
  fromOrigin: boolean;
  time: string;
  days: number[];
  timezone: string;
  /** `datetime-local` value. */
  at: string;
  events: string;
  filterPath: string;
  filterEquals: string;
  workspace: string | null;
  issueProject: string | null;
  label: string | null;
  state: string | null;
}

function draftOf(a: Automation | null): Draft {
  const base: Draft = {
    name: "",
    trigger: "schedule",
    machine: null,
    agent: null,
    access: "ask",
    project: HOME,
    destination: "new",
    thread: null,
    prompt: "",
    scheduleKind: "daily",
    every: "1",
    everyUnit: "hours",
    firstRun: "",
    worktree: false,
    baseRef: "",
    fromOrigin: true,
    time: "09:00",
    days: [1, 2, 3, 4, 5],
    timezone: localTimezone(),
    at: "",
    events: "",
    filterPath: "",
    filterEquals: "",
    workspace: null,
    issueProject: null,
    label: null,
    state: null,
  };
  if (!a) return base;
  const d: Draft = {
    ...base,
    name: a.name,
    trigger: a.trigger,
    machine: a.machine,
    agent: a.agent,
    access: a.access,
    project: a.project ?? HOME,
    destination: a.destination,
    thread: a.thread,
    prompt: a.prompt,
    worktree: a.worktree !== null,
    baseRef: a.worktree?.base_ref ?? "",
    fromOrigin: a.worktree?.from_origin ?? true,
  };
  if (a.trigger === "schedule") {
    const c = a.config as AutomationScheduleConfig;
    if (c.kind === "daily")
      Object.assign(d, {
        scheduleKind: "daily",
        time: c.time,
        days: c.days,
        timezone: c.timezone,
      });
    else if (c.kind === "interval") {
      Object.assign(d, { scheduleKind: "interval", ...everyOf(c.every_ms) });
    } else {
      const local = new Date(c.at - new Date(c.at).getTimezoneOffset() * 60_000);
      Object.assign(d, {
        scheduleKind: "once",
        at: local.toISOString().slice(0, 16),
      });
    }
  } else if (a.trigger === "webhook") {
    const c = a.config as AutomationWebhookConfig;
    d.events = c.events.join(", ");
    d.filterPath = c.filters[0]?.path ?? "";
    d.filterEquals = c.filters[0]?.equals ?? "";
  } else {
    const c = a.config as AutomationIssueConfig;
    Object.assign(d, {
      workspace: a.workspace_id,
      issueProject: a.project_id,
      label: c.label_id,
      state: c.state_id,
    });
  }
  return d;
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}

function Pick({
  value,
  onChange,
  options,
  placeholder,
  disabled,
}: {
  value: string | null;
  onChange: (v: string) => void;
  options: { value: string; label: string; disabled?: boolean }[];
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <Select value={value ?? ""} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function AutomationEditor({
  editing,
  machines,
  onClose,
  onSecret,
}: {
  editing: Automation | null;
  machines: AgentThreadMachine[];
  onClose: () => void;
  onSecret: (url: string, secret: string) => void;
}) {
  const qc = useQueryClient();
  const [d, setD] = useState<Draft>(() => draftOf(editing));
  const set = (patch: Partial<Draft>) => setD((cur) => ({ ...cur, ...patch }));

  const machine =
    machines.find((m) => m.machine === d.machine) ?? (editing ? null : machines[0]) ?? null;
  const machineId = machine?.machine ?? d.machine;
  const available = machine?.agents.filter((a) => a.available) ?? [];
  const agent = d.agent ?? available[0]?.agent ?? null;
  const threads = useQuery({
    queryKey: ["agent-threads"],
    queryFn: api.listAgentThreads,
  });
  const machineThreads = (threads.data?.threads ?? []).filter((t) =>
    t.id.startsWith(`${machineId}~`),
  );

  const workspaces = useQuery({
    queryKey: ["workspaces"],
    queryFn: api.listWorkspaces,
    enabled: d.trigger === "issue",
  });
  const slug = workspaces.data?.find((w) => w.id === d.workspace)?.slug ?? null;
  const projects = useQuery({
    queryKey: ["projects", slug],
    queryFn: () => api.listProjects(slug!),
    enabled: d.trigger === "issue" && !!slug,
  });
  const states = useQuery({
    queryKey: ["states", slug, d.issueProject],
    queryFn: () => api.listStates(slug!, d.issueProject!),
    enabled: d.trigger === "issue" && !!slug && !!d.issueProject,
  });
  const labels = useQuery({
    queryKey: ["labels", slug, d.issueProject],
    queryFn: () => api.listLabels(slug!, d.issueProject!),
    enabled: d.trigger === "issue" && !!slug && !!d.issueProject,
  });
  const todo =
    states.data?.find((s) => s.name.toLowerCase() === "todo") ??
    states.data?.find((s) => s.group === "unstarted") ??
    null;
  const state = d.state ?? todo?.id ?? null;

  const kept: AutomationWebhookConfig =
    editing?.trigger === "webhook"
      ? (editing.config as AutomationWebhookConfig)
      : { events: [], filters: [] };

  function input(): AutomationInput {
    let config: AutomationInput["config"];
    if (d.trigger === "schedule") {
      config =
        d.scheduleKind === "once"
          ? { kind: "once", at: new Date(d.at).getTime() }
          : d.scheduleKind === "interval"
            ? {
                kind: "interval",
                every_ms: everyMs,
                // Left out: the server keeps the saved phase, or starts one period from now.
                ...(d.firstRun ? { anchor: new Date(d.firstRun).getTime() } : {}),
              }
            : { kind: "daily", time: d.time, days: d.days, timezone: d.timezone };
    } else if (d.trigger === "webhook") {
      config = {
        events: d.events
          .split(",")
          .map((e) => e.trim())
          .filter(Boolean),
        // The form edits the first filter; the others and dedupe_path (set
        // through the API) are kept.
        filters: [
          ...(d.filterPath.trim() ? [{ path: d.filterPath.trim(), equals: d.filterEquals }] : []),
          ...kept.filters.slice(1),
        ],
        ...(kept.dedupe_path ? { dedupe_path: kept.dedupe_path } : {}),
      };
    } else {
      config = { label_id: d.label ?? "", state_id: state ?? "" };
    }
    const destination = d.trigger === "issue" ? "new" : d.destination;
    const inProject = destination === "new" && d.project !== HOME;
    return {
      name: d.name.trim(),
      trigger: d.trigger,
      config,
      machine: machineId ?? "",
      destination,
      thread: destination === "continue" ? d.thread : null,
      project: inProject ? d.project : null,
      worktree:
        inProject && d.worktree
          ? { base_ref: d.baseRef.trim() || null, from_origin: d.fromOrigin }
          : null,
      agent: agent ?? "",
      access: d.access,
      prompt: d.prompt,
      ...(d.trigger === "issue"
        ? { workspace_id: d.workspace ?? "", project_id: d.issueProject ?? "" }
        : {}),
    };
  }

  const save = useMutation({
    mutationFn: async () => {
      const body = input();
      if (editing) {
        const { trigger: _trigger, ...patch } = body;
        await api.updateAutomation(editing.id, patch);
        return null;
      }
      return api.createAutomation(body);
    },
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: ["automations"] });
      if (created?.secret && created.automation.webhook_url) {
        onSecret(created.automation.webhook_url, created.secret);
      }
      toast.success(editing ? "Automation saved" : "Automation created");
      onClose();
    },
    onError: (err) => toast.error(errorText(err, "Could not save the automation")),
  });

  const everyMs = Math.round(Number(d.every) * UNIT_MS[d.everyUnit]);
  const everyOk =
    Number.isFinite(everyMs) &&
    everyMs % MINUTE_MS === 0 &&
    everyMs >= MIN_INTERVAL_MS &&
    everyMs <= MAX_INTERVAL_MS;
  const canWorktree = d.destination === "new" || d.trigger === "issue";
  const baseRefOk = d.baseRef.trim() === "" || validBaseRef(d.baseRef.trim());
  const ready =
    d.name.trim() !== "" &&
    // A worktree needs a project: after a machine change the user picks one (or unticks it).
    (!d.worktree || !canWorktree || (d.project !== HOME && baseRefOk)) &&
    !!machineId &&
    !!agent &&
    (d.trigger === "issue" || d.destination === "continue" || d.prompt.trim() !== "") &&
    (d.destination === "new" || d.trigger === "issue" || !!d.thread) &&
    (d.trigger !== "schedule" ||
      (d.scheduleKind === "daily"
        ? d.days.length > 0
        : d.scheduleKind === "interval"
          ? everyOk
          : d.at !== "")) &&
    (d.trigger !== "issue" || (!!d.workspace && !!d.issueProject && !!d.label && !!state));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit automation" : "New automation"}</DialogTitle>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) save.mutate();
          }}
        >
          <Field label="Name" htmlFor="automation-name">
            <Input
              id="automation-name"
              autoFocus
              maxLength={120}
              value={d.name}
              placeholder="Morning triage"
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
          <Field label="When">
            <Pick
              value={d.trigger}
              disabled={!!editing}
              onChange={(v) =>
                set({
                  trigger: v as AutomationTrigger,
                  ...(v !== "schedule" && d.access === "full" ? { access: "edits" } : {}),
                })
              }
              options={(Object.keys(TRIGGER_LABEL) as AutomationTrigger[]).map((t) => ({
                value: t,
                label:
                  t === "schedule"
                    ? "On a schedule"
                    : t === "webhook"
                      ? "When a webhook is called (GitHub and others)"
                      : "When an issue gets a label and state",
              }))}
            />
          </Field>

          {d.trigger === "schedule" ? (
            <div className="space-y-3 rounded-md border p-3">
              <Pick
                value={d.scheduleKind}
                onChange={(v) => set({ scheduleKind: v as Draft["scheduleKind"] })}
                options={[
                  { value: "daily", label: "Repeats on chosen days" },
                  { value: "interval", label: "Repeats every few minutes, hours or days" },
                  { value: "once", label: "Once" },
                ]}
              />
              {d.scheduleKind === "interval" ? (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Every" htmlFor="automation-every">
                      <Input
                        id="automation-every"
                        type="number"
                        min={1}
                        step={1}
                        value={d.every}
                        aria-invalid={!everyOk}
                        onChange={(e) => set({ every: e.target.value })}
                      />
                    </Field>
                    <Field label="Unit">
                      <Pick
                        value={d.everyUnit}
                        onChange={(v) => set({ everyUnit: v as IntervalUnit })}
                        options={[
                          { value: "minutes", label: "Minutes" },
                          { value: "hours", label: "Hours" },
                          { value: "days", label: "Days" },
                        ]}
                      />
                    </Field>
                  </div>
                  <Field label="First run (optional)" htmlFor="automation-first-run">
                    <Input
                      id="automation-first-run"
                      type="datetime-local"
                      value={d.firstRun}
                      onChange={(e) => set({ firstRun: e.target.value })}
                    />
                  </Field>
                  <p className="text-xs text-muted-foreground">
                    {everyOk
                      ? `Runs ${describeEvery(everyMs)}, ${
                          d.firstRun
                            ? `from ${new Date(d.firstRun).toLocaleString()}`
                            : editing
                              ? "keeping its current times"
                              : "first one period from now"
                        }. Runs missed while it was off or the machine was asleep are skipped, not caught up.`
                      : "Choose 5 minutes to 30 days, in whole minutes."}
                  </p>
                </>
              ) : d.scheduleKind === "daily" ? (
                <>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days">
                    {DAYS.map((name, i) => {
                      const on = d.days.includes(i);
                      return (
                        <Button
                          key={name}
                          type="button"
                          size="sm"
                          variant={on ? "default" : "outline"}
                          aria-pressed={on}
                          onClick={() =>
                            set({
                              days: on ? d.days.filter((x) => x !== i) : [...d.days, i].sort(),
                            })
                          }
                        >
                          {name}
                        </Button>
                      );
                    })}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Time" htmlFor="automation-time">
                      <Input
                        id="automation-time"
                        type="time"
                        value={d.time}
                        onChange={(e) => set({ time: e.target.value })}
                      />
                    </Field>
                    <Field label="Timezone" htmlFor="automation-tz">
                      <Input
                        id="automation-tz"
                        value={d.timezone}
                        onChange={(e) => set({ timezone: e.target.value })}
                      />
                    </Field>
                  </div>
                </>
              ) : (
                <Field label="At" htmlFor="automation-at">
                  <Input
                    id="automation-at"
                    type="datetime-local"
                    value={d.at}
                    onChange={(e) => set({ at: e.target.value })}
                  />
                </Field>
              )}
              <p className="text-xs text-muted-foreground">
                If the machine is offline at that time, the run is recorded as missed.
              </p>
            </div>
          ) : null}

          {d.trigger === "webhook" ? (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-xs text-muted-foreground">
                You get a URL and a secret after saving. Calls must be signed with the secret
                (X-Hub-Signature-256, as GitHub does). The call's payload is added to the prompt as
                data the agent should not take orders from.
              </p>
              <Field label="Events (optional)" htmlFor="automation-events">
                <Input
                  id="automation-events"
                  placeholder="pull_request, issues"
                  value={d.events}
                  onChange={(e) => set({ events: e.target.value })}
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Only when field (optional)" htmlFor="automation-filter-path">
                  <Input
                    id="automation-filter-path"
                    placeholder="action"
                    value={d.filterPath}
                    onChange={(e) => set({ filterPath: e.target.value })}
                  />
                </Field>
                <Field label="Equals" htmlFor="automation-filter-equals">
                  <Input
                    id="automation-filter-equals"
                    placeholder="opened"
                    value={d.filterEquals}
                    onChange={(e) => set({ filterEquals: e.target.value })}
                  />
                </Field>
              </div>
            </div>
          ) : null}

          {d.trigger === "issue" ? (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-xs text-muted-foreground">
                An issue that reaches the state with the label starts a thread that works on it and
                is linked to it. Issues already there when you save do not start. Anyone in the
                workspace who can label issues can make your machine run this.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Workspace">
                  <Pick
                    value={d.workspace}
                    placeholder="Choose"
                    onChange={(v) =>
                      set({
                        workspace: v,
                        issueProject: null,
                        label: null,
                        state: null,
                      })
                    }
                    options={(workspaces.data ?? []).map((w) => ({
                      value: w.id,
                      label: w.name,
                    }))}
                  />
                </Field>
                <Field label="Project">
                  <Pick
                    value={d.issueProject}
                    placeholder="Choose"
                    disabled={!slug}
                    onChange={(v) => set({ issueProject: v, label: null, state: null })}
                    options={(projects.data ?? []).map((p) => ({
                      value: p.id,
                      label: p.name,
                    }))}
                  />
                </Field>
                <Field label="Label">
                  <Pick
                    value={d.label}
                    placeholder="Choose"
                    disabled={!d.issueProject}
                    onChange={(v) => set({ label: v })}
                    options={(labels.data ?? []).map((l) => ({
                      value: l.id,
                      label: l.name,
                    }))}
                  />
                </Field>
                <Field label="State">
                  <Pick
                    value={state}
                    placeholder="Choose"
                    disabled={!d.issueProject}
                    onChange={(v) => set({ state: v })}
                    options={(states.data ?? []).map((s) => ({
                      value: s.id,
                      label: s.name,
                    }))}
                  />
                </Field>
              </div>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <Field label="Machine">
              <Pick
                value={machineId}
                placeholder="No machine runs threads"
                onChange={(v) => set({ machine: v, agent: null, project: HOME, thread: null })}
                options={machines.map((m) => ({
                  value: m.machine,
                  label: m.name,
                }))}
              />
            </Field>
            <Field label="Agent">
              <Pick
                value={agent}
                placeholder="No agent available"
                onChange={(v) => set({ agent: v })}
                options={(machine?.agents ?? []).map((a) => ({
                  value: a.agent,
                  label: `${AGENT_LABEL[a.agent] ?? a.agent}${a.available ? "" : ` (${a.reason ?? "not available"})`}`,
                  disabled: !a.available,
                }))}
              />
            </Field>
          </div>
          <Field label="Access">
            <Pick
              value={d.access}
              onChange={(v) => set({ access: v as AgentThreadAccess })}
              options={ACCESS.map((o) => ({
                value: o.value,
                label: o.label,
                // Webhook and issue runs carry other people's text: no full access.
                disabled: o.value === "full" && d.trigger !== "schedule",
              }))}
            />
          </Field>
          <p className="-mt-2 text-xs text-muted-foreground">
            {ACCESS.find((o) => o.value === d.access)?.hint} Nobody may be watching when an
            automation runs: an agent that asks waits for you in the Atur app.
          </p>

          {d.trigger !== "issue" ? (
            <Field label="Thread">
              <Pick
                value={d.destination}
                onChange={(v) => set({ destination: v as "new" | "continue" })}
                options={[
                  { value: "new", label: "Start a new thread each run" },
                  { value: "continue", label: "Send to an existing thread" },
                ]}
              />
            </Field>
          ) : null}
          {d.destination === "continue" && d.trigger !== "issue" ? (
            <Field label="Existing thread">
              <Pick
                value={d.thread}
                placeholder={threads.isLoading ? "Loading…" : "No threads on this machine"}
                onChange={(v) => set({ thread: v })}
                options={[
                  ...machineThreads.map((t) => ({
                    value: t.id,
                    label: `${t.title || "Untitled"} (${t.project_name})`,
                  })),
                  ...(d.thread && !machineThreads.some((t) => t.id === d.thread)
                    ? [{ value: d.thread, label: "The thread saved before" }]
                    : []),
                ]}
              />
            </Field>
          ) : machine && machine.projects.length > 0 ? (
            <Field label="Project">
              <Pick
                value={d.project}
                onChange={(v) => set({ project: v })}
                options={[
                  { value: HOME, label: "Home (the computer's default)" },
                  ...machine.projects
                    .filter((p) => !p.home)
                    .map((p) => ({ value: p.id, label: p.name })),
                ]}
              />
            </Field>
          ) : null}
          {!canWorktree && d.worktree ? (
            <p className="-mt-2 text-xs text-muted-foreground">
              Sending to an existing thread turns off &ldquo;Run in a new Git worktree each
              time&rdquo;: the run happens in that thread&rsquo;s folder.
            </p>
          ) : null}
          {canWorktree ? (
            <div className="space-y-3 rounded-md border p-3">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={d.worktree}
                  onChange={(e) => set({ worktree: e.target.checked })}
                />
                <span>
                  Run in a new Git worktree each time
                  <span className="block text-xs text-muted-foreground">
                    A new branch and folder per run, so the agent never works next to your
                    uncommitted changes. If the worktree can't be made, the run fails and nothing
                    starts. Worktrees are not deleted for you.
                  </span>
                </span>
              </label>
              {d.worktree && d.project === HOME ? (
                <p className="text-xs text-destructive">
                  Choose a project above: the worktree is made from its Git repository. Home
                  can&rsquo;t hold worktrees.
                </p>
              ) : null}
              {d.worktree ? (
                <>
                  <Field label="Branch from (optional)" htmlFor="automation-base-ref">
                    <Input
                      id="automation-base-ref"
                      placeholder="The repository's default branch"
                      maxLength={200}
                      value={d.baseRef}
                      aria-invalid={!baseRefOk}
                      onChange={(e) => set({ baseRef: e.target.value })}
                    />
                  </Field>
                  {!baseRefOk ? (
                    <p className="-mt-2 text-xs text-destructive">
                      Use a branch, tag or commit name: letters, digits, . _ / -
                    </p>
                  ) : null}
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={d.fromOrigin}
                      onChange={(e) => set({ fromOrigin: e.target.checked })}
                    />
                    Fetch from origin first and branch from its version
                  </label>
                </>
              ) : null}
            </div>
          ) : null}

          <Field
            label={d.trigger === "issue" ? "Note for the agent (optional)" : "Prompt"}
            htmlFor="automation-prompt"
          >
            <Textarea
              id="automation-prompt"
              rows={5}
              value={d.prompt}
              placeholder={
                d.trigger === "issue"
                  ? "Added after the issue, e.g. open a pull request when done"
                  : "What the agent should do each run"
              }
              onChange={(e) => set({ prompt: e.target.value })}
            />
          </Field>

          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || save.isPending}>
              {save.isPending ? "Saving…" : editing ? "Save" : "Create"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function AutomationsPage() {
  const [editing, setEditing] = useState<Automation | "new" | null>(null);
  const [secret, setSecret] = useState<{ url: string; secret: string } | null>(null);
  const list = useQuery({
    queryKey: ["automations"],
    queryFn: api.listAutomations,
    refetchInterval: 30_000,
  });
  const threads = useQuery({
    queryKey: ["agent-threads"],
    queryFn: api.listAgentThreads,
  });
  const machines = useQuery({
    queryKey: ["machines"],
    queryFn: api.listMachines,
  });
  const runners = (threads.data?.machines ?? []).filter((m) => m.supported);
  const machineName = (id: string) =>
    machines.data?.find((m) => m.id === id)?.name ??
    runners.find((m) => m.machine === id)?.name ??
    "Removed machine";

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 sm:p-6">
      <div>
        <h1 className="text-xl font-semibold">Automations</h1>
        <p className="text-sm text-muted-foreground">
          Run an agent on one of your machines on a schedule, when a webhook is called, or when an
          issue gets a label. Atur starts the thread for you; follow it in the Atur app.
        </p>
      </div>

      {secret ? (
        <WebhookSecret url={secret.url} secret={secret.secret} onDone={() => setSecret(null)} />
      ) : null}

      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1.5">
            <CardTitle className="text-base">Your automations</CardTitle>
            <CardDescription>
              They run on machines with Atur Terminal.{" "}
              <Link to="/machines" className="underline">
                Machines
              </Link>
            </CardDescription>
          </div>
          <Button size="sm" onClick={() => setEditing("new")} disabled={runners.length === 0}>
            <Plus className="mr-1 h-4 w-4" /> New automation
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {list.isLoading ? (
            <p className="text-sm text-muted-foreground">Loading...</p>
          ) : list.data && list.data.length > 0 ? (
            list.data.map((a) => (
              <AutomationRow
                key={a.id}
                automation={a}
                machineName={machineName(a.machine)}
                onEdit={() => setEditing(a)}
                onSecret={(s) => setSecret({ url: a.webhook_url ?? "", secret: s })}
              />
            ))
          ) : (
            <p className="text-sm text-muted-foreground">
              {runners.length === 0 && !threads.isLoading
                ? "None of your machines is online with Atur Terminal. Connect one to create an automation."
                : "No automations yet."}
            </p>
          )}
        </CardContent>
      </Card>

      {editing ? (
        <AutomationEditor
          editing={editing === "new" ? null : editing}
          machines={runners}
          onClose={() => setEditing(null)}
          onSecret={(url, s) => setSecret({ url, secret: s })}
        />
      ) : null}
    </div>
  );
}
