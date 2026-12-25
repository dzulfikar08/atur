import { describe, expect, test } from "bun:test";

import {
  actionErrorText,
  canRewind,
  canStop,
  clockTime,
  draftAnswered,
  heldText,
  modelChoices,
  pickOption,
  promptFromLabel,
  questionAnswers,
  sortThreads,
  threadStatusLabel,
  threadTitle,
  threadToolIcon,
  turnRunning,
  usageLimitText,
  type QuestionDraft,
} from "./thread-meta";
import type { ThreadQuestion, ThreadState, ThreadSummary } from "./thread-wire";

function thread(id: string, state: ThreadState, background = 0): ThreadSummary {
  return {
    id,
    project: "p",
    projectName: "P",
    directory: "/p",
    agent: "codex",
    title: id,
    state,
    live: true,
    background,
    parent: null,
    pullRequest: null,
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

  test("background tasks: a finished thread still runs", () => {
    expect(threadStatusLabel("done", 2)).toBe("2 running in the background");
    expect(threadStatusLabel("idle", 1)).toBe("1 running in the background");
    expect(threadStatusLabel("done", 0)).toBe("Done");
    expect(threadStatusLabel("blocked", 3)).toBe("Needs you");
    const sorted = sortThreads([
      thread("a", "done"),
      thread("b", "done", 1),
      thread("c", "working"),
    ]);
    expect(sorted.map((t) => t.id)).toEqual(["b", "c", "a"]);
  });

  test("turns, steering and going back", () => {
    expect(turnRunning("working")).toBe(true);
    expect(turnRunning("blocked")).toBe(true);
    expect(turnRunning("done")).toBe(false);
    const point = { prompt: 4, files: false, rewind: true, fork: false };
    expect(canRewind("done", point, 0)).toBe(true);
    expect(canRewind("working", point, 0)).toBe(false);
    expect(canRewind("blocked", point, 0)).toBe(false);
    expect(canRewind("done", point, 1)).toBe(false);
    expect(canRewind("done", { ...point, rewind: false }, 0)).toBe(false);
    expect(canRewind("done", null, 0)).toBe(false);
  });

  test("notices", () => {
    expect(heldText({ reason: "turns", waiting: 2 })).toContain("2 messages from other threads");
    expect(heldText({ reason: "stopped", waiting: 0 })).toBe("You stopped this thread.");
    const now = new Date(2026, 11, 25, 9, 0);
    const at = new Date(2026, 11, 25, 14, 5).getTime() / 1000;
    expect(clockTime(at, now)).toBe("14:05");
    expect(clockTime(new Date(2026, 11, 26, 8, 0).getTime() / 1000, now)).toBe("Sat 08:00");
    expect(clockTime(new Date(2027, 0, 9, 8, 0).getTime() / 1000, now)).toBe("9/1 08:00");
    expect(usageLimitText({ reached: true, usedPercent: 100, resetsAt: at }, now)).toBe(
      "The agent reached its usage limit. It resets at 14:05.",
    );
    expect(usageLimitText({ reached: false, usedPercent: 81.6, resetsAt: 0 }, now)).toBe(
      "The agent has used 82% of its usage limit.",
    );
  });

  test("prompts from elsewhere are labelled", () => {
    expect(promptFromLabel(undefined)).toBeNull();
    expect(promptFromLabel({ origin: "pullRequest", threads: [] })).toBe("From a pull request");
    expect(promptFromLabel({ origin: "report", threads: [{ id: "1", title: "Child" }] })).toBe(
      "Report from Child",
    );
    expect(promptFromLabel({ origin: "message", threads: [] })).toBe("From another thread");
  });

  test("model choices start with Default", () => {
    expect(modelChoices([])).toEqual([{ id: null, label: "Default" }]);
    expect(
      modelChoices([
        { id: "o", name: "Opus", default: true },
        { id: "s", name: "Sonnet", default: false },
      ]),
    ).toEqual([
      { id: null, label: "Default" },
      { id: "o", label: "Opus (default)" },
      { id: "s", label: "Sonnet" },
    ]);
  });

  test("an old bridge's 501 shows its message, a bare one ours", () => {
    const err = (status: number, message: string) => Object.assign(new Error(message), { status });
    expect(actionErrorText(err(501, "This Terminal can't answer questions yet."))).toBe(
      "This Terminal can't answer questions yet.",
    );
    expect(actionErrorText(err(501, "Request failed (501)"))).toContain("Update Atur Terminal");
    expect(actionErrorText(err(409, "busy"))).toBe("busy");
    expect(actionErrorText("x")).toBeUndefined();
  });
});

describe("question answers", () => {
  const single: ThreadQuestion = {
    header: "Theme",
    text: "Which?",
    options: [
      { label: "Light", description: "" },
      { label: "Dark", description: "" },
    ],
    multiSelect: false,
    allowText: false,
  };
  const multi: ThreadQuestion = { ...single, multiSelect: true };
  const free: ThreadQuestion = { ...single, options: [] };
  const empty: QuestionDraft = { selected: [], text: "" };

  test("single choice replaces, multiple toggles", () => {
    const a = pickOption(single, empty, "Light");
    expect(pickOption(single, a, "Dark").selected).toEqual(["Dark"]);
    expect(pickOption(single, a, "Light").selected).toEqual([]);
    const m = pickOption(multi, pickOption(multi, empty, "Light"), "Dark");
    expect(m.selected).toEqual(["Light", "Dark"]);
    expect(pickOption(multi, m, "Light").selected).toEqual(["Dark"]);
  });

  test("every question must be answered; text only where it goes", () => {
    expect(draftAnswered(single, undefined)).toBe(false);
    expect(draftAnswered(single, { selected: [], text: "typed" })).toBe(false);
    expect(draftAnswered(free, { selected: [], text: "  " })).toBe(false);
    expect(draftAnswered(free, { selected: [], text: "mine" })).toBe(true);
    const request = { id: "q", questions: [single, free] };
    expect(questionAnswers(request, [{ selected: ["Dark"], text: "" }, empty])).toBeNull();
    expect(
      questionAnswers(request, [
        { selected: ["Dark"], text: "ignored" },
        { selected: [], text: " mine " },
      ]),
    ).toEqual([{ selected: ["Dark"] }, { selected: [], text: "mine" }]);
  });
});
