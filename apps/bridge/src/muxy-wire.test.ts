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
      // header (length 24, version 2, channel 1, kind 23), then [[0, [[key, press, 0, 0, text, codepoint, false]]]]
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
        "f4",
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
          { provider: 0, available: true, reason: null },
          { provider: 12, available: false, reason: "No Z.ai token is set" },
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
