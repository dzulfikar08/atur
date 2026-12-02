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
      },
    ]);
    expect(list.machines[0]?.projects.map((p) => p.home)).toEqual([true, false]);
    expect(list.machines[0]?.agents[0]).toEqual({
      agent: "claude",
      available: false,
      reason: "not installed",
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
