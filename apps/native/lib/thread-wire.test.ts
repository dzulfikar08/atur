import { describe, expect, test } from "bun:test";

import {
  camelKeys,
  issueRouteOf,
  parseEvent,
  parseFrame,
  parseHistory,
  parseInfo,
  parseRecord,
  parseThreadList,
  siblingThreadId,
  threadSessionOf,
} from "./thread-wire";

describe("camelKeys", () => {
  test("rewrites snake_case keys deeply and leaves values alone", () => {
    expect(
      camelKeys({
        more_before: true,
        records: [{ seq: 1, event: { kind: "x", input_tokens: 2 } }],
      }),
    ).toEqual({ moreBefore: true, records: [{ seq: 1, event: { kind: "x", inputTokens: 2 } }] });
    expect(camelKeys({ text: "a_b" })).toEqual({ text: "a_b" });
  });
});

describe("parse", () => {
  test("events of every kind, defensively", () => {
    expect(parseEvent({ kind: "textDelta", item: "a", text: "hi" })).toEqual({
      kind: "textDelta",
      item: "a",
      text: "hi",
    });
    expect(parseEvent({ kind: "toolStarted", item: "t", tool: "laser", title: "x" })).toEqual({
      kind: "toolStarted",
      item: "t",
      tool: "other",
      title: "x",
    });
    expect(parseEvent({ kind: "approvalResolved", id: "p", decision: null })).toEqual({
      kind: "approvalResolved",
      id: "p",
      decision: null,
    });
    expect(parseEvent({ kind: "approvalRequested", approval: {} })).toEqual({ kind: "unknown" });
    expect(parseEvent({ kind: "somethingNew" })).toEqual({ kind: "unknown" });
    expect(parseEvent(null)).toEqual({ kind: "unknown" });
    expect(parseEvent({ kind: "exited", code: null })).toEqual({ kind: "exited", code: null });
  });

  test("records need a seq", () => {
    expect(parseRecord({ time: 1, event: {} })).toBeNull();
    expect(parseRecord({ seq: 3, event: { kind: "turnStarted" } })).toEqual({
      seq: 3,
      time: 0,
      event: { kind: "turnStarted" },
    });
  });

  test("the thread list, snake_cased by the Worker", () => {
    const list = parseThreadList({
      threads: [
        {
          id: "m1~12",
          project: "p",
          project_name: "Atur",
          directory: "/x",
          agent: "codex",
          title: "Fix",
          state: "blocked",
          live: true,
        },
        { id: "" },
      ],
      machines: [
        {
          machine: "m1",
          name: "Box",
          supported: true,
          projects: [
            { id: "h", name: "Home", directory: "/home/u", home: true },
            { id: "p", name: "Atur", directory: "/x" },
          ],
          agents: [
            { agent: "claude", available: false, reason: "not installed" },
            { agent: "codex", available: true, reason: null },
          ],
        },
      ],
    });
    expect(list.threads).toEqual([
      {
        id: "m1~12",
        project: "p",
        projectName: "Atur",
        directory: "/x",
        agent: "codex",
        title: "Fix",
        state: "blocked",
        live: true,
        background: 0,
        parent: null,
        pullRequest: null,
      },
    ]);
    expect(list.machines[0]?.projects.map((p) => p.home)).toEqual([true, false]);
    expect(list.machines[0]?.agents[0]).toEqual({
      agent: "claude",
      available: false,
      reason: "not installed",
      models: [],
    });
  });

  test("history, either spelling", () => {
    expect(parseHistory({ records: [{ seq: 1, event: {} }], more_before: true }).moreBefore).toBe(
      true,
    );
    expect(parseHistory({ records: [], moreBefore: false })).toEqual({
      records: [],
      moreBefore: false,
    });
  });

  test("stream frames", () => {
    const opened = parseFrame(
      JSON.stringify({
        type: "opened",
        info: {
          agent: "claude",
          title: "T",
          state: "blocked",
          model: null,
          agentSession: null,
          pending: [{ id: "p", tool: "edit", title: "edit x", canAllowForSession: true }],
        },
        records: [{ seq: 4, time: 9, event: { kind: "prompt", text: "go" } }],
        moreBefore: true,
        restart: 3,
      }),
    );
    expect(opened).toEqual({
      type: "opened",
      info: {
        agent: "claude",
        title: "T",
        state: "blocked",
        model: null,
        agentSession: null,
        pending: [{ id: "p", tool: "edit", title: "edit x", canAllowForSession: true }],
        terminal: null,
        link: null,
        settings: null,
        queue: { prompts: [], paused: false },
        pendingQuestions: [],
        background: { count: 0, tasks: [] },
        held: null,
      },
      records: [{ seq: 4, time: 9, event: { kind: "prompt", text: "go" } }],
      moreBefore: true,
      restart: 3,
    });
    expect(parseFrame('{"type":"closed","reason":""}')).toEqual({ type: "closed", reason: "" });
    expect(parseFrame('{"type":"error","message":"gone"}')).toEqual({
      type: "error",
      message: "gone",
    });
    expect(parseFrame("not json")).toBeNull();
    expect(parseFrame('{"type":"later"}')).toBeNull();
  });
});

describe("issue links and terminals (ATUR-10/11)", () => {
  const link = {
    label: "ATUR-11",
    title: "Link agent threads to issues",
    url: "https://app.diatur.com/joyodigitama/projects/p-1/issues/11",
  };

  test("info carries the terminal and the link; bad links are dropped", () => {
    expect(parseInfo({ terminal: "9", link })).toMatchObject({ terminal: "9", link });
    expect(parseInfo({})).toMatchObject({ terminal: null, link: null });
    expect(parseInfo({ link: { ...link, url: "http://x" } }).link).toBeNull();
    expect(parseInfo({ link: { ...link, label: "" } }).link).toBeNull();
  });

  test("image events need a hash and a size", () => {
    const hash = "a".repeat(64);
    expect(
      parseEvent({ kind: "image", item: "t1", hash, width: 1280, height: 800, thumbnail_size: 9 }),
    ).toEqual({ kind: "image", item: "t1", hash, width: 1280, height: 800 });
    for (const bad of [
      { hash: "../x", width: 1, height: 1 },
      { hash: "A".repeat(64), width: 1, height: 1 },
      { hash, width: 0, height: 1 },
      { hash, width: 1, height: 99_999 },
    ]) {
      expect(parseEvent({ kind: "image", item: "t", ...bad })).toEqual({ kind: "unknown" });
    }
  });

  test("handedOff and linked events", () => {
    expect(parseEvent({ kind: "handedOff", terminal: "9" })).toEqual({
      kind: "handedOff",
      terminal: "9",
    });
    expect(parseEvent({ kind: "handedOff", terminal: null })).toEqual({
      kind: "handedOff",
      terminal: null,
    });
    expect(parseEvent({ kind: "linked", link })).toEqual({ kind: "linked", link });
    expect(parseEvent({ kind: "linked", link: null })).toEqual({ kind: "linked", link: null });
  });

  test("Atur issue URLs map to the app's issue screen", () => {
    expect(issueRouteOf(link.url)).toEqual({
      slug: "joyodigitama",
      projectId: "p-1",
      issueId: "11",
    });
    expect(issueRouteOf(`${link.url}?tab=comments`)?.issueId).toBe("11");
    expect(issueRouteOf("https://example.com/a/projects/b/issues/1")).toBeNull();
    expect(issueRouteOf("https://app.diatur.com/a/projects/b/issues/x")).toBeNull();
  });
});

describe("agent thread features (wire 2.3)", () => {
  const hash = "b".repeat(64);
  const image = { hash, size: 10, width: 640, height: 480, thumbnail_size: 3 };
  const question = {
    id: "q1",
    item: "t9",
    questions: [
      {
        header: "Theme",
        text: "Which theme?",
        options: [
          { label: "Light", description: "Bright" },
          { label: "Dark", description: "" },
        ],
        multi_select: false,
        allow_text: true,
      },
    ],
  };

  test("opened info carries settings, queue, questions, background and held, either spelling", () => {
    const info = parseInfo(
      camelKeys({
        settings: { model: "opus", effort: "high", fast: true, access: "edits", plan: true },
        queue: {
          prompts: [{ id: "18446744073709551615", text: "next", images: [image] }],
          paused: true,
        },
        pending_questions: [question, { id: "q2", questions: [] }],
        background: { count: 3, tasks: [{ id: "b1", tool: "command", title: "npm run dev" }] },
        held: { reason: "serverDied", waiting: 2 },
      }),
    );
    expect(info.settings).toEqual({
      model: "opus",
      effort: "high",
      fast: true,
      access: "edits",
      plan: true,
    });
    expect(info.queue).toEqual({
      prompts: [
        {
          id: "18446744073709551615",
          text: "next",
          images: [{ hash, size: 10, width: 640, height: 480, thumbnailSize: 3 }],
        },
      ],
      paused: true,
    });
    // A request without questions is unusable.
    expect(info.pendingQuestions).toEqual([
      {
        id: "q1",
        item: "t9",
        questions: [
          {
            header: "Theme",
            text: "Which theme?",
            options: [
              { label: "Light", description: "Bright" },
              { label: "Dark", description: "" },
            ],
            multiSelect: false,
            allowText: true,
          },
        ],
      },
    ]);
    expect(info.background).toEqual({
      count: 3,
      tasks: [{ id: "b1", tool: "command", title: "npm run dev" }],
    });
    expect(info.held).toEqual({ reason: "serverDied", waiting: 2 });
  });

  test("an old bridge's info has none of them", () => {
    expect(parseInfo({ agent: "claude" })).toMatchObject({
      settings: null,
      queue: { prompts: [], paused: false },
      pendingQuestions: [],
      background: { count: 0, tasks: [] },
      held: null,
    });
  });

  test("new event kinds", () => {
    expect(parseEvent(camelKeys({ kind: "questionRequested", question }))).toMatchObject({
      kind: "questionRequested",
      question: { id: "q1", questions: [{ allowText: true }] },
    });
    expect(parseEvent({ kind: "questionResolved", id: "q1", answered: true })).toEqual({
      kind: "questionResolved",
      id: "q1",
      answered: true,
    });
    expect(parseEvent({ kind: "planProposed", item: "p", text: "1. a" })).toEqual({
      kind: "planProposed",
      item: "p",
      text: "1. a",
    });
    expect(parseEvent({ kind: "compacted", automatic: true, tokensBefore: 9 })).toEqual({
      kind: "compacted",
      automatic: true,
      tokensBefore: 9,
    });
    expect(
      parseEvent({ kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 1_700_000_000 }),
    ).toEqual({ kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 1_700_000_000 });
    expect(parseEvent({ kind: "checkpoint", prompt: 4, files: true, rewind: true })).toEqual({
      kind: "checkpoint",
      prompt: 4,
      files: true,
      rewind: true,
      fork: false,
    });
    expect(parseEvent({ kind: "rewound", to: 4, files: false })).toEqual({
      kind: "rewound",
      to: 4,
      files: false,
    });
    expect(parseEvent({ kind: "rewound" })).toEqual({ kind: "unknown" });
    expect(parseEvent({ kind: "delegated", thread: { id: "77", title: "Child" } })).toEqual({
      kind: "delegated",
      thread: { id: "77", title: "Child" },
    });
    expect(parseEvent({ kind: "held", held: null })).toEqual({ kind: "held", held: null });
    expect(parseEvent({ kind: "held", held: { reason: "later", waiting: 1 } })).toEqual({
      kind: "held",
      held: { reason: "other", waiting: 1 },
    });
    expect(
      parseEvent({
        kind: "pullRequests",
        pullRequests: [
          {
            repository: "github.com/o/r",
            number: 12,
            url: "https://github.com/o/r/pull/12",
            source: "linked",
            watch: true,
          },
          { number: 13, url: "javascript:alert(1)" },
        ],
      }),
    ).toEqual({
      kind: "pullRequests",
      pullRequests: [
        {
          number: 12,
          url: "https://github.com/o/r/pull/12",
          watch: true,
          repository: "github.com/o/r",
        },
      ],
    });
    expect(
      parseEvent({
        kind: "configured",
        settings: { model: null, effort: null, fast: false, access: "full", plan: false },
      }),
    ).toEqual({
      kind: "configured",
      settings: { model: null, effort: null, fast: false, access: "full", plan: false },
    });
    expect(parseEvent({ kind: "queue", queue: { prompts: [{ id: 5, text: "x" }] } })).toEqual({
      kind: "queue",
      queue: { prompts: [{ id: "5", text: "x", images: [] }], paused: false },
    });
    expect(parseEvent({ kind: "unknown", index: 23 })).toEqual({ kind: "unknown", index: 23 });
    expect(parseEvent({ kind: "commands" })).toEqual({ kind: "unknown" });
  });

  test("prompts carry images, steer and where they came from", () => {
    expect(parseEvent({ kind: "prompt", text: "hi" })).toEqual({ kind: "prompt", text: "hi" });
    expect(
      parseEvent(
        camelKeys({
          kind: "prompt",
          text: "look",
          images: [image, { hash: "nope" }],
          steer: true,
          from: { origin: "report", threads: [{ id: "9", title: "Child" }] },
        }),
      ),
    ).toEqual({
      kind: "prompt",
      text: "look",
      images: [{ hash, size: 10, width: 640, height: 480, thumbnailSize: 3 }],
      steer: true,
      from: { origin: "report", threads: [{ id: "9", title: "Child" }] },
    });
  });

  test("list rows and agents gain background, parent, pull request and models", () => {
    const list = parseThreadList({
      threads: [
        {
          id: "m1~12",
          background: 2,
          parent: "m1~3",
          pull_request: { number: 4, state: "open", checks: null },
        },
      ],
      machines: [
        {
          machine: "m1",
          agents: [
            {
              agent: "claude",
              available: true,
              models: [{ id: "opus", name: "Opus", default: true }, { id: "" }, { id: "haiku" }],
            },
          ],
        },
      ],
    });
    expect(list.threads[0]).toMatchObject({
      background: 2,
      parent: "m1~3",
      pullRequest: { number: 4, state: "open", checks: null },
    });
    expect(list.machines[0]?.agents[0]?.models).toEqual([
      { id: "opus", name: "Opus", default: true },
      { id: "haiku", name: "haiku", default: false },
    ]);
  });

  test("thread ids on the same machine", () => {
    expect(siblingThreadId("m1~12", "77")).toBe("m1~77");
    expect(siblingThreadId("m1~12", "m2~77")).toBe("m2~77");
    expect(siblingThreadId("12", "77")).toBe("77");
    expect(threadSessionOf("m1~12")).toBe("12");
    expect(threadSessionOf("12")).toBe("12");
  });
});
