import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { toast } from "sonner";
import {
  ApiError,
  api,
  type AgentSession,
  type AgentThreadAccess,
  type AgentThreadMachine,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Bot } from "@/lib/icons";
import { cn } from "@/lib/utils";

const AGENT_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  zai: "Z.ai",
};

const STATE_LABEL: Record<AgentSession["state"], string> = {
  working: "Working",
  done: "Done",
  blocked: "Needs you",
  idle: "Idle",
  unknown: "Linked",
};

const ACCESS: { value: AgentThreadAccess; label: string; hint: string }[] = [
  { value: "ask", label: "Ask first", hint: "Asks before editing files or running commands." },
  {
    value: "edits",
    label: "Edit files",
    hint: "Edits files in the project; asks before commands.",
  },
  { value: "full", label: "Full access", hint: "Edits and runs anything without asking." },
];

/** The Home project: no `project` in the start, the machine picks its default. */
const HOME = "__home__";

/**
 * Agent sessions linked to an issue (terminal panes and agent threads, with
 * their state and machine), and "Start agent thread": a thread on one of the
 * user's machines whose first prompt is the issue (ATUR-11). The web has no
 * thread view; the phone app opens threads.
 */
export default function IssueAgentThreads({
  issueId,
  slug,
  updatedAt,
}: {
  issueId: string;
  slug: string;
  /** The issue's updated_at as shown: the thread's prompt is this version of the issue. */
  updatedAt: string;
}) {
  const [open, setOpen] = useState(false);
  const sessions = useQuery({
    queryKey: ["issue-agent-sessions", issueId],
    queryFn: () => api.listIssueAgentSessions(issueId),
    refetchInterval: 15_000,
  });
  // Machine names: the user's own machines (no call to the machines themselves).
  const machines = useQuery({
    queryKey: ["machines"],
    queryFn: api.listMachines,
    staleTime: 60_000,
    enabled: (sessions.data ?? []).some((s) => s.machine_id),
  });
  const machineName = new Map((machines.data ?? []).map((m) => [m.id, m.name] as const));
  // The start dialog's choices ask every online machine: only while it is open.
  const threads = useQuery({
    queryKey: ["agent-threads"],
    queryFn: api.listAgentThreads,
    staleTime: 30_000,
    enabled: open,
  });
  const settings = useQuery({
    queryKey: ["agent-session-settings", slug],
    queryFn: () => api.agentSessionSettings(slug),
    enabled: open,
    staleTime: 60_000,
  });
  const rows = sessions.data ?? [];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium flex items-center gap-2">
          <Bot className="h-4 w-4" /> Agents ({rows.length})
        </h3>
        <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setOpen(true)}>
          Start agent thread
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No agent works on this issue. Start a thread on one of your machines, or link a terminal
          from Panes.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((s) => (
            <li
              key={s.id}
              className="flex items-center gap-2 rounded-md border px-3 py-2 text-xs"
              data-testid="issue-agent-session"
            >
              <span className="font-medium">
                {AGENT_LABEL[s.agent ?? ""] ?? s.agent ?? "Agent"}
              </span>
              <span className="text-muted-foreground">
                {s.kind === "thread" ? "thread" : "terminal"}
                {s.machine_id ? ` on ${machineName.get(s.machine_id) ?? "a machine"}` : ""}
              </span>
              {s.title ? <span className="truncate text-muted-foreground">· {s.title}</span> : null}
              <span
                className={cn(
                  "ml-auto shrink-0 font-semibold",
                  s.state === "blocked" ? "text-[var(--state-amber)]" : "text-muted-foreground",
                )}
                title={new Date(s.state_at).toLocaleString()}
              >
                {s.ended_at ? "Ended" : STATE_LABEL[s.state]} ·{" "}
                {formatDistanceToNow(new Date(s.state_at), { addSuffix: true })}
              </span>
            </li>
          ))}
        </ul>
      )}
      <StartThreadDialog
        open={open}
        onOpenChange={setOpen}
        issueId={issueId}
        updatedAt={updatedAt}
        review={settings.data?.on_done === "review"}
        machines={(threads.data?.machines ?? []).filter((m) => m.supported)}
        loading={threads.isLoading}
      />
    </div>
  );
}

function StartThreadDialog({
  open,
  onOpenChange,
  issueId,
  updatedAt,
  review,
  machines,
  loading,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issueId: string;
  updatedAt: string;
  /** The workspace posts finished turns to the issue (on_done "review"). */
  review: boolean;
  machines: AgentThreadMachine[];
  loading: boolean;
}) {
  const qc = useQueryClient();
  const [machinePick, setMachinePick] = useState<string | null>(null);
  const [agentPick, setAgentPick] = useState<string | null>(null);
  const [projectPick, setProjectPick] = useState<string>(HOME);
  const [access, setAccess] = useState<AgentThreadAccess>("ask");
  const [note, setNote] = useState("");

  // Picks that don't exist on the chosen machine fall back to its first available ones.
  const machine = machines.find((m) => m.machine === machinePick) ?? machines[0];
  const available = machine?.agents.filter((a) => a.available) ?? [];
  const agent = available.find((a) => a.agent === agentPick)?.agent ?? available[0]?.agent ?? null;
  const project = machine?.projects.find((p) => p.id === projectPick && !p.home) ?? null;

  const start = useMutation({
    mutationFn: () =>
      api.startIssueThread({
        machine: machine!.machine,
        issue: issueId,
        issue_updated_at: updatedAt,
        agent: agent!,
        access,
        ...(project ? { project: project.id } : {}),
        ...(note.trim() ? { prompt: note.trim() } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["issue-agent-sessions", issueId] });
      void qc.invalidateQueries({ queryKey: ["agent-threads"] });
      toast.success(`Thread started on ${machine!.name}. Follow it in the Atur app.`);
      setNote("");
      onOpenChange(false);
    },
    onError: (err) => {
      let message = "Could not start the thread";
      if (err instanceof ApiError) {
        try {
          const body = JSON.parse(err.message) as { error?: string; message?: string };
          message = body.error ?? body.message ?? message;
        } catch {
          // HTTPException replies are plain text.
          if (err.message && err.message.length < 300) message = err.message;
        }
      }
      toast.error(message);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Start agent thread</DialogTitle>
        </DialogHeader>
        {!machine ? (
          <p className="text-sm text-muted-foreground">
            {loading
              ? "Looking for your machines…"
              : "None of your machines runs agent threads. Update Atur Terminal on your computer and keep the bridge connected."}
          </p>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (agent) start.mutate();
            }}
          >
            <p className="text-xs text-muted-foreground">
              The agent gets this issue's key, title and description as its first prompt, and the
              thread is linked to the issue.
            </p>
            {review ? (
              <p className="rounded-md border px-3 py-2 text-xs" data-testid="review-notice">
                Finished turns post their diff and summary to this issue, and move it to review.
              </p>
            ) : null}
            {machines.length > 1 ? (
              <div className="space-y-1.5">
                <Label>Machine</Label>
                <Select value={machine.machine} onValueChange={setMachinePick}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {machines.map((m) => (
                      <SelectItem key={m.machine} value={m.machine}>
                        {m.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>Agent</Label>
                <Select value={agent ?? ""} onValueChange={setAgentPick} disabled={!agent}>
                  <SelectTrigger>
                    <SelectValue placeholder="No agent available" />
                  </SelectTrigger>
                  <SelectContent>
                    {machine.agents.map((a) => (
                      <SelectItem key={a.agent} value={a.agent} disabled={!a.available}>
                        {AGENT_LABEL[a.agent] ?? a.agent}
                        {a.available ? "" : ` (${a.reason ?? "not available"})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Access</Label>
                <Select value={access} onValueChange={(v) => setAccess(v as AgentThreadAccess)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ACCESS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <p className="-mt-2 text-xs text-muted-foreground">
              {ACCESS.find((o) => o.value === access)?.hint}
            </p>
            {machine.projects.length > 0 ? (
              <div className="space-y-1.5">
                <Label>Project</Label>
                <Select value={project?.id ?? HOME} onValueChange={setProjectPick}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={HOME}>Home (the computer's default)</SelectItem>
                    {machine.projects
                      .filter((p) => !p.home)
                      .map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="thread-note">Note for the agent (optional)</Label>
              <Textarea
                id="thread-note"
                rows={3}
                placeholder="Anything to add to the issue, e.g. where to start"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!agent || start.isPending}>
                {start.isPending ? "Starting…" : "Start thread"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
