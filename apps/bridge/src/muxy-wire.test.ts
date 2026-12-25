/**
 * Muxy wire codec against frames Muxy's own protocol tests pin
 * (`muxy-protocol/tests/fixtures/v2/*.bin`, tag v2.2.0): requests this client
 * builds must equal the bytes Muxy builds, replies and pushes must parse.
 */
import { describe, expect, test } from "bun:test";
import {
  CborReader,
  CborWriter,
  FrameParser,
  Kind,
  WireError,
  cursorGeneration,
  decodeCbor,
  frameAck,
  hello,
  keyFrame,
  parseHelloReply,
  parseReply,
  parseThreadRecords,
  parseScreenFrame,
  parseSessionMetadata,
  parseTerminalEvent,
  pasteFrame,
  requests,
  uuidBytes,
  uuidText,
  type Cbor,
} from "./muxy-wire";
import { eventJson, infoJson, recordJson } from "./thread-json";

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const hex = (data: Uint8Array) => Buffer.from(data).toString("hex");

/** One fixture frame → its decoded message. */
function parse(fixture: string) {
  const [message, ...rest] = new FrameParser().push(bytes(fixture));
  expect(rest).toEqual([]);
  if (!message) throw new Error("no message");
  return message;
}

const UUID_1 = "00000000000000000000000000000001";
/** What `infoJson` gives for the fields servers before 2.3.0 leave out. */
const BEFORE_2_3 = {
  settings: null,
  queue: { prompts: [], paused: false },
  pendingQuestions: [],
  background: { count: 0, tasks: [] },
  held: null,
};
const NO_HISTORY = { models: [], plan: false, history: { rewind: false, fork: false } };
const UUID_2 = "00000000000000000000000000000002";

describe("requests equal the frames Muxy encodes", () => {
  test("hello", () => {
    expect(hex(hello())).toBe("0a00000002000000000001818102");
  });

  test("unit and simple requests", () => {
    expect(hex(requests.readActivity(1))).toBe("0d00000002000000000002820182181980");
    expect(hex(requests.acknowledgeActivity(1, ["5", "300"]))).toBe(
      "1200000002000000000002820182181a81820519012c",
    );
    expect(hex(requests.attachWithoutResize(41, "1"))).toBe(
      "0f000000020000000000028218298218278101",
    );
  });

  test("create session (project, operation, directory, size)", () => {
    expect(hex(requests.createSession(1, UUID_1, UUID_2, "/tmp", 4, 1))).toBe(
      "3600000002000000000002820182058450000000000000000000000000000000015000000000000000000000000000000002442f746d70820401",
    );
  });

  test("history page and write input", () => {
    expect(hex(requests.historyPage(3, 1, 42, 500))).toBe(
      "12000000020000000000028203820d8301182a1901f4",
    );
    expect(hex(requests.writeInput(1, 1, new TextEncoder().encode("pwd\r")))).toBe(
      "1300000002000000000002820182181d8201447077640d",
    );
  });

  test("frame ack", () => {
    expect(hex(frameAck(1, 1))).toBe("0a00000002000000000003820101");
  });

  test("terminal input: a key press, a paste", () => {
    const key = { key: "a", modifiers: 0, text: "a", unshiftedCodepoint: 0x61 };
    // The fixture presses with action Repeat and modifiers 1/1; this client always presses.
    const pressed = parse(hex(keyFrame(1, key)));
    expect(pressed.kind).toBe(Kind.TerminalInput);
    expect(pressed.channel).toBe(1);
    expect(hex(keyFrame(1, key))).toBe(
      // header (length 24, version 2, channel 1, kind 23), then [[0, [[key, press, 0, 0, text, codepoint, true]]]]
      "18000000" +
        "0200" +
        "01000000" +
        "17" +
        "81820081" +
        "87" +
        "6161" +
        "820080" +
        "00" +
        "00" +
        "6161" +
        "1861" +
        "f5",
    );
    expect(hex(pasteFrame(1, new TextEncoder().encode("one\ntwo")))).toBe(
      "130000000200010000001781820181476f6e650a74776f",
    );
  });

  test("a project create carries the full descriptor", () => {
    const frame = requests.createProject(5, UUID_2, {
      id: UUID_1,
      directory: "/tmp/x",
      name: "x",
      color: "#e5484d",
    });
    const [message] = new FrameParser().push(new Uint8Array(frame));
    // Request [id, [3, [[operation, [0, [descriptor]]]]]]
    const fields = message?.fields as Cbor[];
    expect(fields[0]).toBe(5);
    const body = (fields[1] as Cbor[])[1] as Cbor[];
    expect((fields[1] as Cbor[])[0]).toBe(3);
    const intent = body[0] as Cbor[];
    expect(uuidText(intent[0] as Cbor)).toBe(UUID_2);
    const descriptor = ((intent[1] as Cbor[])[1] as Cbor[])[0] as Cbor[];
    expect(descriptor).toHaveLength(9);
    expect(uuidText(descriptor[0] as Cbor)).toBe(UUID_1);
    expect(descriptor[1]).toBe(false);
    expect(descriptor[3]).toBe("x");
    expect(descriptor[6]).toBe("#e5484d");
  });
});

describe("messages from the server", () => {
  test("hello reply: version, build and features", () => {
    const m = parse("1a0000000200000000000483810282836766697874757265158102018101");
    expect(m.kind).toBe(Kind.HelloReply);
    expect(parseHelloReply(m.fields as Cbor[])).toEqual({
      versions: [2],
      version: "fixture",
      features: [1],
    });
  });

  test("attached reply: channel, size, styled rows, title, directory", () => {
    const m = parse(
      "49000000020000000000068202820d818c8382081080808100018204015818010001044d757879040250b4f0010001000000000000000084000003f582f5f5644d757879442f746d704100f600",
    );
    const reply = parseReply((m.fields as Cbor[])[1] as Cbor);
    if (reply.type !== "attached") throw new Error(`got ${reply.type}`);
    expect(reply.attached).toMatchObject({
      channel: 1,
      size: { cols: 4, rows: 1 },
      title: "Muxy",
      directory: "/tmp",
      process: null,
      history: [],
      historyCursor: null,
      historyTotal: 0,
    });
    expect(reply.attached.rows).toEqual([
      {
        index: 0,
        runs: [
          {
            text: "Muxy",
            style: {
              fg: { Rgb: [80, 180, 240] },
              bg: { Indexed: 0 },
              bold: true,
              italic: false,
              underline: "None",
              underline_color: "Default",
              invisible: false,
              overline: false,
              inverse: false,
              strikethrough: false,
              faint: false,
            },
          },
        ],
      },
    ]);
  });

  test("pushed frame", () => {
    const m = parse(
      "310000000200010000000a8187820401f601f55818010001044d757879040250b4f0010001000000000000000084000003f582f5f5",
    );
    expect(m.kind).toBe(Kind.Frame);
    const frame = parseScreenFrame(m.fields as Cbor[]);
    expect(frame).toMatchObject({ size: { cols: 4, rows: 1 }, seq: 1, reset: true });
    expect(frame.rows[0]?.runs[0]?.text).toBe("Muxy");
  });

  test("session metadata leaves a trailing missing process as none", () => {
    const m = parse("1d000000020000000000148201826d46696e6973686564207461736b442f746d70");
    expect(m.kind).toBe(Kind.SessionMetadata);
    expect(parseSessionMetadata(m.fields as Cbor[])).toEqual({
      session: "1",
      meta: { title: "Finished task", directory: "/tmp", process: null },
    });
  });

  test("terminal metadata events: title, directory, process, history", () => {
    const events = [
      parse("100000000200010000000b81820081644d757879"),
      parse("0f0000000200010000000b8182058183f5f4f5"),
      parse("0e0000000200010000000b81820481191388"),
    ].map((m) => parseTerminalEvent(m.fields as Cbor[]));
    expect(events[0]).toEqual({ type: "title", title: "Muxy" });
    expect(events[1]).toBeNull(); // input modes: not tracked
    expect(events[2]).toEqual({ type: "history", total: 5000 });
  });

  test("invalidations, session end and restart", () => {
    const changed = parse("0a0000000200000000000f820102");
    expect(changed.kind).toBe(Kind.Changed);
    expect(changed.fields).toEqual([1, 2]);
    expect(parse("0c000000020000000000078201820000").kind).toBe(Kind.SessionEnded);
    expect(parse("080000000200000000000d80").kind).toBe(Kind.ServerRestarting);
  });
});

describe("FrameParser", () => {
  const frames = "0a0000000200000000000f8201020a0000000200000000000f820102";

  test("reassembles frames split at any byte", () => {
    const all = bytes(frames);
    const parser = new FrameParser();
    const seen: number[] = [];
    for (const byte of all) for (const m of parser.push(Uint8Array.of(byte))) seen.push(m.kind);
    expect(seen).toEqual([Kind.Changed, Kind.Changed]);
  });

  test("skips kinds from newer builds but not malformed frames", () => {
    // kind 16 was retired: ignored, the next frame is still read
    const unknown = "0a0000000200000000001082010208000000020000000000" + "0d80";
    const messages = new FrameParser().push(bytes(unknown));
    expect(messages.map((m) => m.kind)).toEqual([Kind.ServerRestarting]);
    expect(() => new FrameParser().push(bytes("0a0000000200000000004f820102"))).toThrow(WireError);
    expect(() => new FrameParser().push(bytes("0a0000000100000000000f820102"))).toThrow(
      /unsupported frame version/,
    );
    expect(() => new FrameParser().push(bytes("020000000200000000000f"))).toThrow(WireError);
  });
});

describe("CBOR", () => {
  test("integers use the shortest form up to u64", () => {
    const w = new CborWriter();
    for (const n of [0, 23, 24, 255, 256, 65535, 65536, 4294967295, 4294967296, 2n ** 64n - 1n])
      w.uint(n);
    expect(hex(w.finish())).toBe(
      "00" +
        "17" +
        "1818" +
        "18ff" +
        "190100" +
        "19ffff" +
        "1a00010000" +
        "1affffffff" +
        "1b0000000100000000" +
        "1bffffffffffffffff",
    );
    const r = new CborReader(w.finish());
    expect([...Array(10)].map(() => r.read())).toEqual([
      0,
      23,
      24,
      255,
      256,
      65535,
      65536,
      4294967295,
      4294967296,
      2n ** 64n - 1n,
    ]);
  });

  test("text, bytes, arrays, null and booleans round-trip", () => {
    const w = new CborWriter();
    w.array(5).str("héllo").bytes(Uint8Array.of(1, 2)).null().bool(true).array(0);
    expect(decodeCbor(w.finish())).toEqual(["héllo", Uint8Array.of(1, 2), null, true, []]);
  });

  test("a length beyond the payload and trailing bytes are rejected", () => {
    expect(() => decodeCbor(bytes("5affffffff00"))).toThrow(WireError);
    expect(() => decodeCbor(bytes("0000"))).toThrow(/trailing/);
    expect(() => decodeCbor(bytes("9f"))).toThrow(WireError); // indefinite length is not used
  });
});

describe("ids", () => {
  test("a uuid is 32 hex digits both ways", () => {
    const id = "e82c5ea846824a8db9a981719985f472";
    expect(uuidText(uuidBytes(id))).toBe(id);
    expect(() => uuidBytes("not-a-uuid")).toThrow(WireError);
  });

  test("a history cursor's generation is its high 32 bits", () => {
    expect(cursorGeneration(0xabcd00000007n)).toBe(0xabcd00000000n);
    expect(cursorGeneration(7)).toBe(0n);
  });

  test("session ids beyond 2^53 keep every digit", () => {
    const reply = parseReply([
      0,
      [[[uuidBytes(UUID_1), 14829814951068633905n, new TextEncoder().encode("/x")]]],
    ]);
    if (reply.type !== "sessions") throw new Error("not sessions");
    expect(reply.sessions[0]?.id).toBe("14829814951068633905");
  });
});

// Agent thread frames, from `muxy-protocol` samples.rs (agent_request_samples,
// agent_reply_samples): session 1, project uuid 1, operation uuid 2, directory /work.
const THREAD_RECORDS =
  "720200000200010000001a819483011b000001a229f128018200817446697820746865206661696c696e67207465737483021b000001a229f128028201816c303139612d73657373696f6e83031b000001a229f1280382028083041b000001a229f12804820382656d73672d31674c6f6f6b696e6783051b000001a229f12805820482656d73672d31744c6f6f6b696e672061742074686520746573742e83061b000001a229f12806820582656d73672d316d54686520617373657274696f6e83071b000001a229f128078206836663616c6c2d31006a636172676f207465737483081b000001a229f128088207826663616c6c2d316e72756e6e696e672031207465737483091b000001a229f128098208836663616c6c2d31f5626f6b830a1b000001a229f1280a8209826663616c6c2d328183702f776f726b2f7372632f6c69622e727301724040202d31202b312040400a2d610a2b620a830b1b000001a229f1280b820a81782464696666202d2d67697420612f7372632f6c69622e727320622f7372632f6c69622e7273830c1b000001a229f1280c820b856137006a636172676f20746573746663616c6c2d31f5830d1b000001a229f1280d820c82613700830e1b000001a229f1280e820d831904b0190320185a830f1b000001a229f1280f820e817446697820746865206661696c696e67207465737483101b000001a229f12810820f81781b5265747279696e6720616674657220612072617465206c696d697483111b000001a229f128118210810083121b000001a229f128128210810183131b000001a229f1281382108182028170546865206167656e742065786974656483141b000001a229f1281482118100";

describe("agent thread requests equal the frames Muxy encodes", () => {
  test("list agents, open with after, history, prompt, interrupt, answer", () => {
    expect(hex(requests.agentListAgents(1))).toBe("1000000002000000000002820182183081820080");
    expect(hex(requests.agentOpen(3, "1", 100, 4))).toBe(
      "140000000200000000000282038218308182028301186404",
    );
    expect(hex(requests.agentHistory(4, "1", 10, 50))).toBe(
      "1400000002000000000002820482183081820383010a1832",
    );
    expect(hex(requests.agentPrompt(5, "1", "Also update the docs"))).toBe(
      "26000000020000000000028205821830818204820174416c736f207570646174652074686520646f6373",
    );
    expect(hex(requests.agentInterrupt(6, "1"))).toBe("110000000200000000000282068218308182058101");
    expect(hex(requests.agentAnswer(7, "1", "7", 1))).toBe(
      "140000000200000000000282078218308182068301613701",
    );
  });

  test("open without after leaves the trailing None out", () => {
    // [3, [48, [[2, [1, 100]]]]]
    expect(hex(requests.agentOpen(3, "1", 100, null))).toBe(
      "1300000002000000000002820382183081820282011864",
    );
  });

  test("start: a None between fields is null, trailing ones are left out", () => {
    const start = {
      project: UUID_1,
      operation: UUID_2,
      directory: "/work",
      provider: 1,
      model: "gpt-5.5",
      access: 0,
      resume: null,
      prompt: "Fix the failing test",
    };
    expect(hex(requests.agentStart(2, start))).toBe(
      "59000000020000000000028202821830818201818850000000000000000000000000000000015000000000000000000000000000000002452f776f726b01676770742d352e3500f67446697820746865206661696c696e672074657374",
    );
    const bare = hex(requests.agentStart(2, { ...start, model: null, prompt: null }));
    // StartThread = [project, operation, directory, 1, null, 0]
    expect(bare.endsWith("452f776f726b01f600")).toBe(true);
    expect(bare).toContain("8186");
  });

  test("list project sessions: the project alone, or paged and pinned", () => {
    expect(hex(requests.listProjectSessions(3, UUID_1, null, null))).toBe(
      "1d0000000200000000000282038204815000000000000000000000000000000001",
    );
    const paged = decodeCbor(requests.listProjectSessions(3, UUID_1, "9", 2).subarray(11));
    expect((paged as Cbor[])[1]).toEqual([4, [uuidBytes(UUID_1), 9, 2]]);
    const pinned = decodeCbor(requests.listProjectSessions(3, UUID_1, null, 2).subarray(11));
    expect((pinned as Cbor[])[1]).toEqual([4, [uuidBytes(UUID_1), null, 2]]);
  });
});

describe("agent thread replies and pushes", () => {
  const reply = (fixture: string) => {
    const message = parse(fixture);
    expect(message.kind).toBe(Kind.Reply);
    return parseReply((message.fields as Cbor[])[1] as Cbor);
  };

  test("agents: providers with availability and why not", () => {
    expect(
      reply(
        "2c00000002000000000006820182182a81820081828200f5830cf4744e6f205a2e616920746f6b656e20697320736574",
      ),
    ).toEqual({
      type: "agent",
      reply: {
        type: "agents",
        agents: [
          { provider: 0, available: true, reason: null, ...NO_HISTORY },
          { provider: 12, available: false, reason: "No Z.ai token is set", ...NO_HISTORY },
        ],
      },
    });
  });

  test("started: the thread's session", () => {
    expect(
      reply(
        "2900000002000000000006820282182a8182018183500000000000000000000000000000000101452f776f726b",
      ),
    ).toEqual({
      type: "agent",
      reply: { type: "started", session: { project: UUID_1, id: "1", directory: "/work" } },
    });
  });

  test("opened: channel, info with a pending approval, records, no restart", () => {
    const r = reply(
      "9700000002000000000006820382182a81820281840186017446697820746865206661696c696e672074657374036c303139612d73657373696f6e676770742d352e3581856137006a636172676f20746573746663616c6c2d31f58283011b000001a229f128018200817446697820746865206661696c696e67207465737483021b000001a229f128028201816c303139612d73657373696f6ef4",
    );
    if (r.type !== "agent" || r.reply.type !== "opened") throw new Error(`got ${r.type}`);
    const { opened } = r.reply;
    expect(opened.channel).toBe(1);
    expect(opened.moreBefore).toBe(false);
    expect(opened.restart).toBeNull();
    expect(infoJson(opened.info)).toEqual({
      agent: "codex",
      title: "Fix the failing test",
      state: "blocked",
      model: "gpt-5.5",
      agentSession: "019a-session",
      pending: [
        {
          id: "7",
          tool: "command",
          title: "cargo test",
          item: "call-1",
          canAllowForSession: true,
        },
      ],
      terminal: null,
      link: null,
      ...BEFORE_2_3,
    });
    expect(opened.records.map(recordJson)).toEqual([
      { seq: 1, time: 1796000000001, event: { kind: "prompt", text: "Fix the failing test" } },
      { seq: 2, time: 1796000000002, event: { kind: "ready", agentSession: "019a-session" } },
    ]);
  });

  test("history page and accepted", () => {
    const page = reply(
      "3600000002000000000006820482182a81820381828183011b000001a229f128018200817446697820746865206661696c696e672074657374f5",
    );
    if (page.type !== "agent" || page.reply.type !== "page") throw new Error(`got ${page.type}`);
    expect(page.reply.moreBefore).toBe(true);
    expect(page.reply.records.map(recordJson)).toEqual([
      { seq: 1, time: 1796000000001, event: { kind: "prompt", text: "Fix the failing test" } },
    ]);
    expect(reply("1000000002000000000006820582182a81820480")).toEqual({
      type: "agent",
      reply: { type: "accepted" },
    });
  });

  test("an agent reply from a newer build is unknown, not ok", () => {
    // [42, [[9, []]]]
    expect(parseReply(decodeCbor(bytes("82182a81820980")))).toEqual({
      type: "agent",
      reply: { type: "unknown", index: 9 },
    });
  });

  test("project sessions: a thread names its agent and title", () => {
    expect(
      reply(
        "430000000200000000000682068203818202818583500000000000000000000000000000000101452f776f726b01f6f482007446697820746865206661696c696e672074657374",
      ),
    ).toEqual({
      type: "projectSessions",
      page: {
        revision: 2,
        sessions: [
          {
            info: { project: UUID_1, id: "1", directory: "/work" },
            status: 1,
            attached: false,
            thread: { provider: 0, title: "Fix the failing test" },
          },
        ],
        next: null,
      },
    });
  });

  test("project sessions from a server without threads: a terminal", () => {
    const r = reply(
      "3d0000000200000000000682038203818201818483500000000000000000000000000000000101442f746d700182500000000000000000000000000000000400f5",
    );
    if (r.type !== "projectSessions") throw new Error(`got ${r.type}`);
    expect(r.page.sessions[0]).toMatchObject({ status: 1, attached: true, thread: null });
  });

  test("thread records: every event kind in the contract's JSON", () => {
    const message = parse(THREAD_RECORDS);
    expect(message.kind).toBe(Kind.ThreadRecords);
    expect(message.channel).toBe(1);
    const records = parseThreadRecords((message.fields as Cbor[])[0] as Cbor).map(recordJson);
    expect(records.map((r) => r.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(records[19]?.time).toBe(1796000000020);
    expect(records.map((r) => r.event)).toEqual([
      { kind: "prompt", text: "Fix the failing test" },
      { kind: "ready", agentSession: "019a-session" },
      { kind: "turnStarted" },
      { kind: "textDelta", item: "msg-1", text: "Looking" },
      { kind: "text", item: "msg-1", text: "Looking at the test." },
      { kind: "reasoningDelta", item: "msg-1", text: "The assertion" },
      { kind: "toolStarted", item: "call-1", tool: "command", title: "cargo test" },
      { kind: "toolOutput", item: "call-1", text: "running 1 test" },
      { kind: "toolFinished", item: "call-1", ok: true, output: "ok" },
      {
        kind: "filesChanged",
        item: "call-2",
        changes: [{ path: "/work/src/lib.rs", change: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" }],
      },
      { kind: "turnDiff", diff: "diff --git a/src/lib.rs b/src/lib.rs" },
      {
        kind: "approvalRequested",
        approval: {
          id: "7",
          tool: "command",
          title: "cargo test",
          item: "call-1",
          canAllowForSession: true,
        },
      },
      { kind: "approvalResolved", id: "7", decision: "allow" },
      { kind: "usage", inputTokens: 1200, cachedInputTokens: 800, outputTokens: 90 },
      { kind: "title", text: "Fix the failing test" },
      { kind: "warning", text: "Retrying after a rate limit" },
      { kind: "turnFinished", outcome: "completed" },
      { kind: "turnFinished", outcome: "interrupted" },
      { kind: "turnFinished", outcome: "failed", reason: "The agent exited" },
      { kind: "exited", code: 0 },
    ]);
  });

  test("thread closed carries its reason", () => {
    const message = parse("1d0000000200010000001b81744f70656e656420696e2061207465726d696e616c");
    expect(message).toEqual({
      channel: 1,
      kind: Kind.ThreadClosed,
      fields: ["Opened in a terminal"],
    });
  });

  test("events from a newer build, and missing optional fields", () => {
    expect(eventJson(18)).toEqual({ kind: "unknown", index: 18 });
    expect(eventJson([30, ["anything"]])).toEqual({ kind: "unknown", index: 30 });
    // A known index whose value is unreadable costs only that event.
    expect(eventJson([0, [5]])).toEqual({ kind: "unknown", index: 0 });
    expect(eventJson([8, ["call-1", false]])).toEqual({
      kind: "toolFinished",
      item: "call-1",
      ok: false,
    });
    expect(eventJson([12, ["7"]])).toEqual({ kind: "approvalResolved", id: "7", decision: null });
    expect(eventJson([17, []])).toEqual({ kind: "exited", code: null });
    expect(eventJson([17, [-1]])).toEqual({ kind: "exited", code: -1 });
    expect(eventJson([6, ["c", 42, "t"]])).toMatchObject({ tool: "other" });
    expect(eventJson([16, [[7, ["x"]]]])).toEqual({ kind: "turnFinished", outcome: "completed" });
  });
});

// ATUR-10 fixtures (muxy-protocol tests/fixtures/v2): a thread handed to a terminal.
describe("threads handed to a terminal (ATUR-10)", () => {
  test("open in a terminal and back from one: the session alone", () => {
    // request-624ea9f5e624996b.bin, request-65d1373e87abd4b1.bin
    const open = parse("110000000200000000000282088218308182078101");
    expect(open.fields).toEqual([8, [48, [[7, [1]]]]]);
    const back = parse("110000000200000000000282098218308182088101");
    expect(back.fields).toEqual([9, [48, [[8, [1]]]]]);
  });

  test("opened: info names the terminal it was handed to", () => {
    // reply-2996f6f72aa2e0a5.bin
    const message = parse(
      "3c00000002000000000006820782182a81820281840187007446697820746865206661696c696e672074657374016c303139612d73657373696f6ef6800980f5",
    );
    const r = parseReply((message.fields as Cbor[])[1] as Cbor);
    if (r.type !== "agent" || r.reply.type !== "opened") throw new Error(`got ${r.type}`);
    expect(infoJson(r.reply.opened.info)).toEqual({
      agent: "claude",
      title: "Fix the failing test",
      state: "idle",
      model: null,
      agentSession: "019a-session",
      pending: [],
      terminal: "9",
      link: null,
      ...BEFORE_2_3,
    });
  });

  test("handed off to a terminal, then taken back", () => {
    // thread_records-c2a481869119d5f1.bin
    const message = parse(
      "280000000200010000001a818283181e1b000001a229f1281e8212810983181f1b000001a229f1281f821280",
    );
    const records = parseThreadRecords((message.fields as Cbor[])[0] as Cbor).map(recordJson);
    expect(records).toEqual([
      { seq: 30, time: 1796000000030, event: { kind: "handedOff", terminal: "9" } },
      { seq: 31, time: 1796000000031, event: { kind: "handedOff", terminal: null } },
    ]);
  });
});

// ATUR-11 fixtures (muxy-protocol tests/fixtures/v2, samples.rs `link_samples`):
// StartThread #8 link, AgentRequest::SetLink = 9, ThreadInfo #7 link,
// ThreadEvent::Linked = 19 (a struct: [19, [link]], [19, []] when removed).
// ThreadLink = [label, title, url].
describe("threads linked to an issue (ATUR-11)", () => {
  const IMAGE = {
    kind: "image",
    item: "toolu_01",
    hash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    size: 48213,
    width: 1280,
    height: 800,
    thumbnailSize: 6120,
  } as const;
  const LINK = {
    label: "ATUR-11",
    title: "Link agent threads to issues",
    url: "https://app.diatur.com/joyodigitama/projects/atur/issues/11",
  };
  const LINK_HEX =
    "8367415455522d3131781c4c696e6b206167656e74207468726561647320746f20697373756573783b68747470733a2f2f6170702e6469617475722e636f6d2f6a6f796f6469676974616d612f70726f6a656374732f617475722f6973737565732f3131";

  // request-75264a7285bc338d.bin
  test("start with a link: field #8 after the prompt", () => {
    const start = {
      project: UUID_1,
      operation: "00000000000000000000000000000003",
      directory: "/work",
      provider: 0,
      model: null,
      access: 1,
      resume: null,
      prompt: "Work on ATUR-11",
      link: LINK,
    };
    expect(hex(requests.agentStart(10, start))).toBe(
      `b100000002000000000002820a821830818201818950000000000000000000000000000000015000000000000000000000000000000003452f776f726b00f601f66f576f726b206f6e20415455522d3131${LINK_HEX}`,
    );
    // No link: the start is as before (8 fields).
    expect(hex(requests.agentStart(10, { ...start, link: null }))).toContain("818850");
  });

  // request-24540a0facec0b19.bin, request-98a5f2d70fa5f2a8.bin
  test("set link and unlink", () => {
    expect(hex(requests.agentSetLink(11, "1", LINK))).toBe(
      `7500000002000000000002820b8218308182098201${LINK_HEX}`,
    );
    // SetLink { session, link: None }: the trailing None is left out.
    expect(hex(requests.agentSetLink(12, "1", null))).toBe(
      "1100000002000000000002820c8218308182098101",
    );
  });

  // reply-6dfe55eb5cf7d6f7.bin
  test("opened: info carries the link", () => {
    const message = parse(
      `a900000002000000000006820a82182a8182028184018800781c4c696e6b206167656e74207468726561647320746f20697373756573026c303139612d73657373696f6ef680f6${LINK_HEX}80f4`,
    );
    const r = parseReply((message.fields as Cbor[])[1] as Cbor);
    if (r.type !== "agent" || r.reply.type !== "opened") throw new Error(`got ${r.type}`);
    expect(infoJson(r.reply.opened.info)).toMatchObject({
      state: "working",
      terminal: null,
      link: LINK,
    });
  });

  // thread_records-c6721c6d3d66c978.bin
  test("linked and unlinked records", () => {
    const message = parse(
      `8b0000000200010000001a81828318281b000001a229f12828821381${LINK_HEX}8318291b000001a229f12829821380`,
    );
    const records = parseThreadRecords((message.fields as Cbor[])[0] as Cbor).map(recordJson);
    expect(records).toEqual([
      { seq: 40, time: 1796000000040, event: { kind: "linked", link: LINK } },
      { seq: 41, time: 1796000000041, event: { kind: "linked", link: null } },
    ]);
  });

  // request-889a8f57270dee5d.bin
  test("blob request", () => {
    expect(hex(requests.agentBlob(13, "1", IMAGE.hash, true, 0))).toBe(
      "5500000002000000000002820d82183081820a8401784039663836643038313838346337643635396132666561613063353561643031356133626634663162326230623832326364313564366331356230663030613038f500",
    );
  });

  // reply-5d148dd9d950b9aa.bin
  test("blob reply", () => {
    const message = parse(
      "2000000002000000000006820d82182a8182058183000c4c524946460400000057454250",
    );
    const r = parseReply((message.fields as Cbor[])[1] as Cbor);
    if (r.type !== "agent" || r.reply.type !== "blob") throw new Error(`got ${r.type}`);
    expect(r.reply.offset).toBe(0);
    expect(r.reply.total).toBe(12);
    expect(new TextDecoder().decode(r.reply.bytes.slice(8))).toBe("WEBP");
  });

  // thread_records-5a87605c18ba9a02.bin
  test("image records", () => {
    const message = parse(
      "6f0000000200010000001a81818318321b000001a229f1283282148668746f6f6c755f303178403966383664303831383834633764363539613266656161306335356164303135613362663466316232623062383232636431356436633135623066303061303819bc551905001903201917e8",
    );
    const records = parseThreadRecords((message.fields as Cbor[])[0] as Cbor).map(recordJson);
    expect(records).toEqual([{ seq: 50, time: 1796000000050, event: IMAGE }]);
  });

  test("an image with a malformed hash is unknown, not trusted", () => {
    const w = new CborWriter();
    w.array(1).array(3).uint(1).uint(2).array(2).uint(20).array(6).str("t").str("../x");
    w.uint(1).uint(1).uint(1).uint(1);
    const records = parseThreadRecords(decodeCbor(w.finish()) as Cbor).map(recordJson);
    expect(records[0]?.event).toEqual({ kind: "unknown", index: 20 });
  });
});

// Atur Terminal 2.3.0 fixtures (muxy-protocol tests/fixtures/v2, tag v2.3.0):
// ThreadEvent 21-34, AgentRequest 14/15/16/18/20/25, Prompt's steer, the
// longer ThreadInfo (#8 settings … #15 held), AgentOption's models and
// ThreadListing. Session 1 throughout.
describe("agent threads of Atur Terminal 2.3.0", () => {
  const records = (fixture: string) => {
    const message = parse(fixture);
    expect(message.kind).toBe(Kind.ThreadRecords);
    return parseThreadRecords((message.fields as Cbor[])[0] as Cbor).map(
      (r) => recordJson(r).event,
    );
  };
  const agentReply = (fixture: string) => {
    const r = parseReply((parse(fixture).fields as Cbor[])[1] as Cbor);
    if (r.type !== "agent") throw new Error(`got ${r.type}`);
    return r.reply;
  };
  const opened = (fixture: string) => {
    const r = agentReply(fixture);
    if (r.type !== "opened") throw new Error(`got ${r.type}`);
    return infoJson(r.opened.info);
  };
  const QUESTION = {
    id: "q1",
    item: "call-3",
    questions: [
      {
        header: "Database",
        text: "Which database should the service use?",
        options: [
          { label: "SQLite", description: "One file, no server" },
          { label: "Postgres", description: "Needs a running server" },
        ],
        multiSelect: false,
        allowText: true,
      },
      {
        header: "Extras",
        text: "Which extras do you want?",
        options: [{ label: "Tests", description: "" }],
        multiSelect: true,
        allowText: false,
      },
    ],
  };
  const MAX_U64 = "18446744073709551615";

  test("requests: list threads, configure, queued, answer question, rewind, go on", () => {
    // request-32f97da409babd8d.bin: ListThreads is a unit variant, [14, []]
    expect(hex(requests.agentListThreads(17))).toBe("1000000002000000000002821182183081820e80");
    // request-b111cb766533cddf.bin (plan off: left out), request-918428e2529ab2f4.bin
    const settings = {
      model: "claude-sonnet-5-5",
      effort: "high",
      fast: false,
      access: 2,
      plan: false,
    };
    expect(hex(requests.agentConfigure(13, "1", settings))).toBe(
      "2b00000002000000000002820d82183081820f82018471636c617564652d736f6e6e65742d352d356468696768f402",
    );
    expect(hex(requests.agentConfigure(13, "1", { ...settings, plan: true }))).toBe(
      "2c00000002000000000002820d82183081820f82018571636c617564652d736f6e6e65742d352d356468696768f402f5",
    );
    // A default model and effort are nulls between the fields.
    const defaults = decodeCbor(
      requests.agentConfigure(13, "1", { ...settings, model: null, effort: null }).subarray(11),
    );
    expect((defaults as Cbor[])[1]).toEqual([48, [[15, [1, [null, null, false, 2]]]]]);
    // request-174ba56088ddbdca.bin is Queued with Edit, [16, [1, 3, [0, [text]]]]; the unit
    // actions are derived-enum variants without a value: [1, []] Remove, [2, []] Send.
    const queued = (action: "remove" | "send") =>
      (decodeCbor(requests.agentQueued(14, "1", 3, action).subarray(11)) as Cbor[])[1];
    expect(queued("remove")).toEqual([48, [[16, [1, 3, [1, []]]]]]);
    expect(queued("send")).toEqual([48, [[16, [1, 3, [2, []]]]]]);
    expect(hex(requests.agentQueued(14, "1", 3, "remove"))).toBe(
      "1500000002000000000002820e821830818210830103820180",
    );
    const big = decodeCbor(requests.agentQueued(14, "1", BigInt(MAX_U64), "send").subarray(11));
    expect((big as Cbor[])[1]).toEqual([48, [[16, [1, BigInt(MAX_U64), [2, []]]]]]);
    // request-f762c06acf7ef3f4.bin, request-be74b96c545d0162.bin (decline: trailing None left out)
    expect(
      hex(
        requests.agentAnswerQuestion(16, "1", "q1", [
          { selected: ["SQLite"], text: null },
          { selected: ["Tests"], text: "and docs" },
        ]),
      ),
    ).toBe(
      "2f00000002000000000002821082183081821283016271318281816653514c697465828165546573747368616e6420646f6373",
    );
    expect(hex(requests.agentAnswerQuestion(17, "1", "q1", null))).toBe(
      "140000000200000000000282118218308182128201627131",
    );
    // request-0c6cd7a6bf750236.bin; without text or restore the defaults are left out.
    expect(hex(requests.agentRewind(20, "1", 12, true, "Use a cookie instead"))).toBe(
      "2800000002000000000002821482183081821484010cf574557365206120636f6f6b696520696e7374656164",
    );
    const rewind = (restore: boolean, text: string | null) =>
      (decodeCbor(requests.agentRewind(20, "1", 12, restore, text).subarray(11)) as Cbor[])[1];
    expect(rewind(false, null)).toEqual([48, [[20, [1, 12]]]]);
    expect(rewind(true, null)).toEqual([48, [[20, [1, 12, true]]]]);
    expect(rewind(false, "x")).toEqual([48, [[20, [1, 12, false, "x"]]]]);
    // request-31027b1ec4acff3d.bin
    expect(hex(requests.agentGoOn(35, "1"))).toBe("1300000002000000000002821823821830818218198101");
  });

  test("prompt: steer goes after an empty image list; a plain prompt stays as before", () => {
    // request-c3132c25a5d21864.bin
    expect(hex(requests.agentPrompt(5, "1", "Also update the docs", false))).toBe(
      "26000000020000000000028205821830818204820174416c736f207570646174652074686520646f6373",
    );
    // request-48c31d71d1fbe725.bin has images and steer: [1, text, [[type, bytes]], true]
    const steer = decodeCbor(
      requests.agentPrompt(5, "1", "Also update the docs", true).subarray(11),
    );
    expect((steer as Cbor[])[1]).toEqual([48, [[4, [1, "Also update the docs", [], true]]]]);
  });

  test("records: configured, queue, commands (unknown), question asked and resolved", () => {
    // thread_records-33c590f015933ec2.bin (before plan), thread_records-9df6797039d26d13.bin
    const configured = {
      kind: "configured",
      settings: {
        model: "claude-sonnet-5-5",
        effort: "high",
        fast: false,
        access: "full",
        plan: false,
      },
    } as const;
    expect(
      records(
        "310000000200010000001a81818318281b000001a229f1280082158471636c617564652d736f6e6e65742d352d356468696768f402",
      ),
    ).toEqual([configured]);
    expect(
      records(
        "320000000200010000001a81818318281b000001a229f1280082158571636c617564652d736f6e6e65742d352d356468696768f402f4",
      ),
    ).toEqual([configured]);
    // thread_records-2bae05b47363269e.bin
    expect(
      records(
        "320000000200010000001a81818318291b000001a229f129f4821682818303745468656e207570646174652074686520646f637380f4",
      ),
    ).toEqual([
      {
        kind: "queue",
        queue: { prompts: [{ id: "3", text: "Then update the docs", images: [] }], paused: false },
      },
    ]);
    // thread_records-8284e6f40aa9f39a.bin
    expect(
      records(
        "450000000200010000001a818183182a1b000001a229f12a58821781818366726576696577781a526576696577207468652063757272656e74206368616e676573675b666f6375735d",
      ),
    ).toEqual([{ kind: "unknown", index: 23 }]);
    // thread_records-465f36620271d062.bin
    expect(
      records(
        "c40000000200010000001a818183182b1b000001a229f12abc821818836271316663616c6c2d338285684461746162617365782657686963682064617461626173652073686f756c64207468652073657276696365207573653f82826653514c697465734f6e652066696c652c206e6f207365727665728268506f737467726573764e6565647320612072756e6e696e6720736572766572f4f58566457874726173781957686963682065787472617320646f20796f752077616e743f818265546573747360f5f4",
      ),
    ).toEqual([{ kind: "questionRequested", question: QUESTION }]);
    // thread_records-380defa5ce6db8d6.bin
    expect(records("1d0000000200010000001a818183182c1b000001a229f12b2082181982627131f5")).toEqual([
      { kind: "questionResolved", id: "q1", answered: true },
    ]);
  });

  test("records: plan, compacted, usage limit, checkpoint, rewound, background", () => {
    // thread_records-240c9206a2b0b411.bin
    expect(
      records(
        "4d0000000200010000001a818183182d1b000001a229f12b8482181a8265706c616e31782c2320506c616e0a0a312e20416464207468652073657474696e670a322e2053686f772074686520636172640a",
      ),
    ).toEqual([
      {
        kind: "planProposed",
        item: "plan1",
        text: "# Plan\n\n1. Add the setting\n2. Show the card\n",
      },
    ]);
    // thread_records-5bdcb52ef573d7c6.bin
    expect(
      records("1f0000000200010000001a818183182e1b000001a229f12be882181b82f51a00028c58"),
    ).toEqual([{ kind: "compacted", automatic: true, tokensBefore: 167000 }]);
    // thread_records-85ebf9ea333dcfd6.bin
    expect(
      records("210000000200010000001a818183182f1b000001a229f12c4c82181c83f518641a6b0cf010"),
    ).toEqual([{ kind: "usageLimit", reached: true, usedPercent: 100, resetsAt: 1796010000 }]);
    // thread_records-d2620e91f7fdf4ff.bin
    expect(records("1e0000000200010000001a81818318301b000001a229f12cb082181d84182cf5f5f4")).toEqual(
      [{ kind: "checkpoint", prompt: 44, files: true, rewind: true, fork: false }],
    );
    // thread_records-a5f678dd5d6c0a07.bin (saved and not_restored are not passed on)
    expect(
      records(
        "560000000200010000001a81818318311b000001a229f12d1482181e84182cf57832726566732f617475722f746872656164732f32612f6265666f72652d7265766572742d332d3137393630303030303133303081646c6f6773",
      ),
    ).toEqual([{ kind: "rewound", to: 44, files: true }]);
    // thread_records-1467f3883e92b324.bin
    expect(
      records(
        "410000000200010000001a81818318321b000001a229f12d7882181f820181836962717077613071313800781852756e207468652077686f6c652074657374207375697465",
      ),
    ).toEqual([
      {
        kind: "background",
        background: {
          count: 1,
          tasks: [{ id: "bqpwa0q18", tool: "command", title: "Run the whole test suite" }],
        },
      },
    ]);
  });

  test("records: delegated, report prompts, held, pull requests", () => {
    // thread_records-61db71ce5dae8e1a.bin
    expect(
      records(
        "6e0000000200010000001a81828318321b000001a229f12d78821820821bffffffffffffffff6a466c616b7920746573748318331b000001a229f12ddc8200847622466c616b792074657374222066696e69736865642e80f4820281831bffffffffffffffff6a466c616b79207465737401",
      ),
    ).toEqual([
      { kind: "delegated", thread: { id: MAX_U64, title: "Flaky test" } },
      {
        kind: "prompt",
        text: '"Flaky test" finished.',
        from: { origin: "report", threads: [{ id: MAX_U64, title: "Flaky test" }] },
      },
    ]);
    // thread_records-30c7981af0389528.bin
    expect(records("1c0000000200010000001a81818318341b000001a229f12e4082182181820101")).toEqual([
      { kind: "held", held: { reason: "turns", waiting: 1 } },
    ]);
    // thread_records-863fc5a593b5a4f3.bin
    expect(
      records(
        "6c0000000200010000001a81828318461b000001a229f1303482182281818382746769746875622e636f6d2f61636d652f617475720c01f58318471b000001a229f1309882008473436865636b73206661696c65643a207465737480f482038183016c61636d652f6174757223313200",
      ),
    ).toEqual([
      {
        kind: "pullRequests",
        pullRequests: [
          {
            repository: "github.com/acme/atur",
            number: 12,
            url: "https://github.com/acme/atur/pull/12",
            source: "created",
            watch: true,
          },
        ],
      },
      {
        kind: "prompt",
        text: "Checks failed: test",
        from: { origin: "pullRequest", threads: [{ id: "1", title: "acme/atur#12" }] },
      },
    ]);
  });

  test("records: a prompt's images and steer; held cleared; unknown values stay neutral", () => {
    const hash = "ab".repeat(32);
    expect(
      eventJson([
        0,
        [
          "Look",
          [
            ["prompt-1", hash, 2048, 640, 480, 512],
            ["x", "../bad", 1, 1, 1, 1],
          ],
          true,
        ],
      ]),
    ).toEqual({
      kind: "prompt",
      text: "Look",
      images: [{ hash, size: 2048, width: 640, height: 480, thumbnailSize: 512 }],
      steer: true,
    });
    // No images, no steer, no source: the prompt as servers before 2.3.0 sent it.
    expect(eventJson([0, ["Hi", [], false]])).toEqual({ kind: "prompt", text: "Hi" });
    expect(eventJson([33, []])).toEqual({ kind: "held", held: null });
    expect(eventJson([33, [[9, 0]]])).toEqual({
      kind: "held",
      held: { reason: "other", waiting: 0 },
    });
    expect(eventJson([21, [null, null, true, 7]])).toMatchObject({
      settings: { model: null, effort: null, fast: true, access: "ask", plan: false },
    });
    expect(eventJson([34, [[[["github.com/a/b", 1], 9, false]]]])).toMatchObject({
      pullRequests: [{ source: "other", watch: false }],
    });
    expect(eventJson([0, ["x", [], false, [7, [[2, "t", 0]]]]])).toMatchObject({
      from: { origin: "other", threads: [{ id: "2", title: "t" }] },
    });
    // A broken value costs only its own event.
    expect(eventJson([24, ["q1", null, "not questions"]])).toEqual({
      kind: "unknown",
      index: 24,
    });
    expect(eventJson([32, ["1", "t"]])).toEqual({ kind: "unknown", index: 32 });
  });

  test("opened: settings, queue, pending questions, background and held", () => {
    // reply-a6bccebd6e91f52d.bin: questions and background, no settings
    expect(
      opened(
        "0801000002000000000006821282182a8182028184018e006f5069636b206120646174616261736503f6f680f6f6f68280f480f681836271316663616c6c2d338285684461746162617365782657686963682064617461626173652073686f756c64207468652073657276696365207573653f82826653514c697465734f6e652066696c652c206e6f207365727665728268506f737467726573764e6565647320612072756e6e696e6720736572766572f4f58566457874726173781957686963682065787472617320646f20796f752077616e743f818265546573747360f5f4820181836962717077613071313800781852756e207468652077686f6c65207465737420737569746580f4",
      ),
    ).toEqual({
      agent: "claude",
      title: "Pick a database",
      state: "blocked",
      model: null,
      agentSession: null,
      pending: [],
      terminal: null,
      link: null,
      settings: null,
      queue: { prompts: [], paused: false },
      pendingQuestions: [QUESTION],
      background: {
        count: 1,
        tasks: [{ id: "bqpwa0q18", tool: "command", title: "Run the whole test suite" }],
      },
      held: null,
    });
    // reply-481c8aef7022ab03.bin: settings and a queued prompt
    expect(
      opened(
        "6101000002000000000006820a82182a8182028184018e00781c4c696e6b206167656e74207468726561647320746f20697373756573026c303139612d73657373696f6ef680f68367415455522d3131781c4c696e6b206167656e74207468726561647320746f20697373756573783b68747470733a2f2f6170702e6469617475722e636f6d2f6a6f796f6469676974616d612f70726f6a656374732f617475722f6973737565732f31318571636c617564652d736f6e6e65742d352d356468696768f401f482818303745468656e207570646174652074686520646f637380f4818366726576696577781a526576696577207468652063757272656e74206368616e676573675b666f6375735d8378184e696768746c7920646570656e64656e637920636865636b687363686564756c65782b68747470733a2f2f6170702e6469617475722e636f6d2f73657474696e67732f6175746f6d6174696f6e738082008080f4",
      ),
    ).toMatchObject({
      settings: {
        model: "claude-sonnet-5-5",
        effort: "high",
        fast: false,
        access: "edits",
        plan: false,
      },
      queue: { prompts: [{ id: "3", text: "Then update the docs", images: [] }], paused: false },
      pendingQuestions: [],
      background: { count: 0, tasks: [] },
      held: null,
    });
    // reply-4f664e98247dcc10.bin: family (#14, not passed on) and held (#15)
    expect(
      opened(
        "630000000200000000000682182282182a8182028184019000734d616b6520746865207465737473207061737302f6f680f6f6f68280f480f6808200808282016b52656c6561736520312e3281821bffffffffffffffff6a466c616b79207465737482000280f4",
      ),
    ).toMatchObject({ state: "working", held: { reason: "stopped", waiting: 2 } });
  });

  test("agents: models (the default first), plan mode and history", () => {
    // reply-b567cde1b4f4468d.bin
    expect(
      agentReply(
        "a900000002000000000006820182182a81820081828700f5f681856f636c617564652d6f7075732d352d356f436c61756465204f70757320352e3585636c6f77666d656469756d6468696768657868696768636d6178666d656469756df5818366726576696577781a526576696577207468652063757272656e74206368616e676573675b666f6375735df582f5f5870cf4744e6f205a2e616920746f6b656e206973207365748080f482f4f4",
      ),
    ).toEqual({
      type: "agents",
      agents: [
        {
          provider: 0,
          available: true,
          reason: null,
          models: [
            {
              id: "claude-opus-5-5",
              label: "Claude Opus 5.5",
              efforts: ["low", "medium", "high", "xhigh", "max"],
              defaultEffort: "medium",
              fast: true,
            },
          ],
          plan: true,
          history: { rewind: true, fork: true },
        },
        {
          provider: 12,
          available: false,
          reason: "No Z.ai token is set",
          ...NO_HISTORY,
        },
      ],
    });
  });

  test("list threads: background, parent and pull request badge; older listings are shorter", () => {
    // reply-a7b285e96ffb98e0.bin
    expect(
      agentReply(
        "9000000002000000000006821182182a81820881828701500123456789abcdef0123456789abcdef00782352656672616d652041747572205465726d696e616c2061732041747572204275696c641b000001a229f128000200891bffffffffffffffff500123456789abcdef0123456789abcdef0176526576696577204f70656e2050522055706461746573000102f6830c0002",
      ),
    ).toEqual({
      type: "threads",
      threads: [
        {
          session: "1",
          project: "0123456789abcdef0123456789abcdef",
          provider: 0,
          title: "Reframe Atur Terminal as Atur Build",
          updated: 1796000000000,
          state: 2,
          background: 0,
          parent: null,
          pullRequest: null,
        },
        {
          session: MAX_U64,
          project: "0123456789abcdef0123456789abcdef",
          provider: 1,
          title: "Review Open PR Updates",
          updated: 0,
          state: 1,
          background: 2,
          parent: null,
          pullRequest: { number: 12, state: 0, checks: 2 },
        },
      ],
    });
  });
});
