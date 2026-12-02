import { describe, expect, test } from "bun:test";

import { canStop, sortThreads, threadTitle, threadToolIcon } from "./thread-meta";
import type { ThreadState, ThreadSummary } from "./thread-wire";

function thread(id: string, state: ThreadState): ThreadSummary {
  return {
    id,
    project: "p",
    projectName: "P",
    directory: "/p",
    agent: "codex",
    title: id,
    state,
    live: true,
  };
}

describe("thread meta", () => {
  test("sorts by attention, keeping the server order within a state", () => {
    const sorted = sortThreads([
      thread("a", "idle"),
      thread("b", "working"),
      thread("c", "blocked"),
      thread("d", "done"),
      thread("e", "working"),
    ]);
    expect(sorted.map((t) => t.id)).toEqual(["c", "b", "e", "d", "a"]);
  });

  test("stop only while working or blocked", () => {
    expect(canStop("working")).toBe(true);
    expect(canStop("blocked")).toBe(true);
    expect(canStop("done")).toBe(false);
    expect(canStop(null)).toBe(false);
  });

  test("titles and icons", () => {
    expect(threadTitle({ title: "  ", agent: "zai" })).toBe("Z.ai thread");
    expect(threadTitle({ title: "Fix", agent: "zai" })).toBe("Fix");
    expect(threadToolIcon("command")).toBe("terminal-outline");
    expect(threadToolIcon("other")).toBe("construct-outline");
  });
});
