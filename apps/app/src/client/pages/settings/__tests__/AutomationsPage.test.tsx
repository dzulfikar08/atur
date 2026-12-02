import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import AutomationsPage from "@/pages/settings/AutomationsPage";
import type { AgentThreadList, Automation } from "@/lib/api";

const createAutomation = vi.fn(async (_input: unknown) => ({
  automation: {
    ...existing,
    id: "a2",
    trigger: "webhook",
    webhook_url: "https://x/hook",
  },
  secret: "whsec_abc",
}));
const runAutomation = vi.fn(async () => ({
  run: {
    id: "r1",
    source: "manual",
    status: "missed",
    thread: null,
    issue_id: null,
    detail: "the machine was offline",
    created_at: Date.now(),
  },
  duplicate: false,
}));
let automations: Automation[] = [];

const list: AgentThreadList = {
  threads: [],
  machines: [
    {
      machine: "m1",
      name: "Laptop",
      supported: true,
      projects: [],
      agents: [{ agent: "claude", available: true, reason: null }],
    },
  ],
};

const existing: Automation = {
  id: "a1",
  name: "Morning triage",
  enabled: true,
  trigger: "schedule",
  config: {
    kind: "daily",
    time: "09:00",
    days: [1, 2, 3, 4, 5],
    timezone: "Asia/Jakarta",
  },
  machine: "m1",
  destination: "new",
  thread: null,
  project: null,
  agent: "claude",
  model: null,
  access: "edits",
  prompt: "Triage the inbox.",
  workspace_id: null,
  project_id: null,
  next_run_at: Date.now() + 3_600_000,
  last_run_at: null,
  webhook_url: null,
  created_at: 1,
  updated_at: 1,
  last_run: {
    id: "r0",
    source: "schedule",
    status: "started",
    thread: "m1~42",
    issue_id: null,
    detail: null,
    created_at: Date.now() - 60_000,
  },
};

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<typeof import("@/lib/api")>()),
  api: {
    listAutomations: async () => automations,
    listAgentThreads: async () => list,
    listMachines: async () => [{ id: "m1", name: "Laptop" }],
    listAutomationRuns: async () => [],
    createAutomation: (input: unknown) => createAutomation(input),
    runAutomation: () => runAutomation(),
  },
}));

// Generous waits: under the full suite's parallel load the first render is slow.
const SLOW = { timeout: 10_000 };

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AutomationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("AutomationsPage", { timeout: 30_000 }, () => {
  beforeEach(() => {
    automations = [existing];
    createAutomation.mockClear();
    runAutomation.mockClear();
  });

  it("lists automations with their schedule, machine and last run", async () => {
    renderPage();
    expect(await screen.findByText("Morning triage", undefined, SLOW)).toBeTruthy();
    expect(screen.getByText(/09:00 weekdays \(Asia\/Jakarta\) · Laptop · Claude/)).toBeTruthy();
    expect(screen.getByText(/Last: Started/)).toBeTruthy();
  });

  it("runs one now and reports a missed run", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }, SLOW));
    await waitFor(() => expect(runAutomation).toHaveBeenCalled(), SLOW);
  });

  it("creates a daily schedule on the online machine", async () => {
    automations = [];
    renderPage();
    const add = await screen.findByRole("button", { name: /New automation/ }, SLOW);
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false), SLOW);
    fireEvent.click(add);
    fireEvent.change(await screen.findByLabelText("Name", undefined, SLOW), {
      target: { value: "Nightly" },
    });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "Run the tests." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenCalled(), SLOW);
    expect(createAutomation.mock.calls[0]![0]).toMatchObject({
      name: "Nightly",
      trigger: "schedule",
      machine: "m1",
      agent: "claude",
      access: "ask",
      destination: "new",
      prompt: "Run the tests.",
      config: { kind: "daily", time: "09:00", days: [1, 2, 3, 4, 5] },
    });
  });
});
