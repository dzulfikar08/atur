import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import IssueAgentThreads from "@/components/issues/IssueAgentThreads";
import type { AgentSession, AgentThreadList } from "@/lib/api";

const startIssueThread = vi.fn(async () => ({ thread: { id: "m1~77" } }));
const listAgentThreads = vi.fn(async () => list);
let sessions: AgentSession[] = [];
let onDone = "off";
const list: AgentThreadList = {
  threads: [
    {
      id: "m1~77",
      project: "p",
      project_name: "Home",
      directory: "/home/me",
      agent: "claude",
      title: "Work on Atur issue APP-7",
      state: "working",
      live: true,
    },
  ],
  machines: [
    {
      machine: "m1",
      name: "Laptop",
      supported: true,
      projects: [{ id: "p", name: "Home", directory: "/home/me", home: true }],
      agents: [
        { agent: "claude", available: true, reason: null },
        { agent: "codex", available: false, reason: "codex is not installed" },
      ],
    },
  ],
};

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<typeof import("@/lib/api")>()),
  api: {
    listIssueAgentSessions: async () => sessions,
    listAgentThreads: () => listAgentThreads(),
    listMachines: async () => [{ id: "m1", name: "Laptop" }],
    agentSessionSettings: async () => ({ on_blocked: "comment", on_done: onDone }),
    startIssueThread: (...args: unknown[]) => startIssueThread(...(args as [])),
  },
}));

const session = (over: Partial<AgentSession>): AgentSession => ({
  id: "s1",
  pane_id: "m1~77",
  machine_id: "m1",
  agent: "claude",
  state: "working",
  state_at: Date.now(),
  source: "manual",
  ended_at: null,
  title: "Work on Atur issue APP-7",
  kind: "thread",
  issue: {
    id: "i1",
    key: "APP-7",
    name: "Fix login",
    project_id: "pr",
    workspace_slug: "acme",
    state_name: null,
    state_group: null,
    url: "https://app.diatur.com/acme/projects/pr/issues/7",
  },
  ...over,
});

const renderIt = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IssueAgentThreads issueId="i1" slug="acme" updatedAt="2026-12-01T00:00:00.000Z" />
    </QueryClientProvider>,
  );

describe("IssueAgentThreads", () => {
  beforeEach(() => {
    startIssueThread.mockClear();
    listAgentThreads.mockClear();
    sessions = [];
    onDone = "off";
  });

  it("lists linked threads and terminals with their state and machine", async () => {
    sessions = [
      session({}),
      session({
        id: "s2",
        pane_id: "m1~5",
        agent: "omp",
        state: "blocked",
        title: null,
        kind: "pane",
      }),
    ];
    renderIt();
    expect(await screen.findByText("Agents (2)")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("thread on Laptop")).toBeTruthy());
    expect(screen.getByText("terminal on Laptop")).toBeTruthy();
    expect(screen.getByText(/Needs you/)).toBeTruthy();
    // Labels come from the rows: the machines' thread lists aren't asked.
    expect(listAgentThreads).not.toHaveBeenCalled();
  });

  it("starts a thread for the issue on the only machine with its first available agent", async () => {
    renderIt();
    fireEvent.click(await screen.findByText("Start agent thread"));
    const start = await screen.findByText("Start thread");
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText("Note for the agent (optional)"), {
      target: { value: " tests first " },
    });
    fireEvent.click(start);
    await waitFor(() => expect(startIssueThread).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("review-notice")).toBeNull();
    expect(startIssueThread).toHaveBeenCalledWith({
      machine: "m1",
      issue: "i1",
      issue_updated_at: "2026-12-01T00:00:00.000Z",
      agent: "claude",
      access: "ask",
      prompt: "tests first",
    });
  });

  it("says finished turns go to the issue when the workspace reviews them", async () => {
    onDone = "review";
    renderIt();
    fireEvent.click(await screen.findByText("Start agent thread"));
    expect(await screen.findByTestId("review-notice")).toBeTruthy();
  });
});
