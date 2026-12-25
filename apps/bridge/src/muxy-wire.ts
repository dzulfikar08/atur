/**
 * Muxy 2 wire protocol (protocol version 2), the part the bridge needs:
 * length-prefixed frames, a minimal CBOR codec, the request/reply shapes and
 * the postcard screen rows. Transcribed from `muxy-protocol` (tag v2.3.0,
 * MIT), whose `tests/fixtures/v2/*.bin` the unit tests replay.
 *
 * Frame: `u32 length` (everything after it) | `u16 version` | `u32 channel` |
 * `u8 kind` | payload, little-endian. Channel 0 is control (requests, replies,
 * pushed invalidations); every attached terminal gets its own channel.
 * Every payload but raw input is one CBOR array of the message's fields; a
 * derived enum is `[variant, [fields...]]`, a unit variant `[variant, []]`,
 * and trailing `None` fields are left out.
 */

export const PROTOCOL_VERSION = 2;
/** Features offered by the server's hello reply. Numbers are permanent. */
export const FEATURE_TERMINAL_INPUT = 1;
/** `RequestBody::Agent`: agent threads next to terminal sessions. */
export const FEATURE_AGENT_THREADS = 6;
export const CONTROL = 0;
const HEADER_LEN = 11;
export const MAX_FRAME = 16 * 1024 * 1024;
/** Largest `Input` / `WriteInput` / paste payload the server accepts. */
export const MAX_INPUT = 1024 * 1024;
/** History pages hold 1 through 500 rows. */
export const MAX_HISTORY_ROWS = 500;
/** The most records in one thread message or history page. */
export const MAX_THREAD_RECORDS = 512;

/** Message kinds (the frame header's last byte). */
export const Kind = {
  Hello: 1,
  Request: 2,
  FrameAck: 3,
  HelloReply: 4,
  VersionUnsupported: 5,
  Reply: 6,
  SessionEnded: 7,
  Fatal: 8,
  Input: 9,
  Frame: 10,
  Metadata: 11,
  Mouse: 12,
  ServerRestarting: 13,
  CellSize: 14,
  Changed: 15,
  GitChanged: 17,
  Progress: 18,
  SessionMetadata: 20,
  FilesChanged: 21,
  TerminalInput: 23,
  ThreadRecords: 26,
  ThreadClosed: 27,
} as const;

/** `Changed` topics: what to refetch. */
export const Topic = { Catalog: 0, Sessions: 1, Activity: 2, RemoteAccess: 3 } as const;

/** Request variants this client sends. */
const Req = {
  ListSessions: 1,
  ReadCatalog: 2,
  MutateProject: 3,
  ListProjectSessions: 4,
  CreateSession: 5,
  EndSession: 6,
  Detach: 8,
  Resize: 9,
  HistoryPage: 13,
  ReadActivity: 25,
  AcknowledgeActivity: 26,
  SyncSessionReferences: 21,
  Git: 24,
  WriteInput: 29,
  AttachWithoutResize: 39,
  Agent: 48,
} as const;

/** `AgentRequest` variants. */
const AgentReq = {
  ListAgents: 0,
  Start: 1,
  Open: 2,
  History: 3,
  Prompt: 4,
  Interrupt: 5,
  Answer: 6,
  OpenInTerminal: 7,
  FromTerminal: 8,
  SetLink: 9,
  Blob: 10,
  ListThreads: 14,
  Configure: 15,
  Queued: 16,
  AnswerQuestion: 18,
  Rewind: 20,
  GoOn: 25,
} as const;

/** `QueueAction` variants without a value (a derived enum: `[index, []]`). */
export const QueueActionNumber = { remove: 1, send: 2 } as const;
export type QueueActionName = keyof typeof QueueActionNumber;

/** `GitAction` variants this client sends. */
const GitAct = { Worktree: 11 } as const;
/** `GitReply` variants this client reads. */
const GitRep = { Project: 5, WorktreeSetupFailed: 20 } as const;

/** Reply variants this client reads. */
export const Rep = {
  Sessions: 0,
  Catalog: 1,
  ProjectMutated: 2,
  ProjectSessions: 3,
  SessionCreated: 4,
  SessionEnded: 5,
  Detached: 6,
  Resized: 7,
  Pong: 8,
  Error: 9,
  Attached: 13,
  HistoryPage: 14,
  SessionReferencesSynced: 21,
  Git: 24,
  Activity: 25,
  InputWritten: 29,
  Agent: 42,
} as const;

/** `ErrorReply.code` numbers. */
export const ErrorCode = {
  UnknownProject: 0,
  CatalogChanged: 1,
  UnknownSession: 2,
  UnknownChannel: 3,
  BadSize: 4,
  BadPath: 5,
  SpawnFailed: 6,
  BadRequest: 7,
  SavedContentUnavailable: 8,
  StaleHistoryCursor: 9,
  HistoryUnavailable: 10,
  PersistenceFailed: 11,
  Unauthorized: 12,
  Unsupported: 13,
} as const;

// ── CBOR (the subset the protocol uses) ───────────────────────────────────

/** A u64 as the protocol sees it: a number while exact, a bigint beyond 2^53. */
export type U64 = number | bigint;

export class WireError extends Error {}

const text = new TextDecoder("utf-8");
const utf8 = new TextEncoder();

export class CborWriter {
  private buf = new Uint8Array(256);
  private len = 0;

  private reserve(n: number): void {
    if (this.len + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  private head(major: number, value: U64): void {
    const m = major << 5;
    const v = BigInt(value);
    if (v < 0n) throw new WireError("negative length");
    if (v < 24n) {
      this.reserve(1);
      this.buf[this.len++] = m | Number(v);
    } else if (v < 0x100n) {
      this.reserve(2);
      this.buf[this.len++] = m | 24;
      this.buf[this.len++] = Number(v);
    } else if (v < 0x10000n) {
      this.reserve(3);
      this.buf[this.len++] = m | 25;
      this.buf[this.len++] = Number(v >> 8n);
      this.buf[this.len++] = Number(v & 0xffn);
    } else if (v < 0x100000000n) {
      this.reserve(5);
      this.buf[this.len++] = m | 26;
      for (let shift = 24n; shift >= 0n; shift -= 8n)
        this.buf[this.len++] = Number((v >> shift) & 0xffn);
    } else {
      if (v >= 1n << 64n) throw new WireError("integer exceeds u64");
      this.reserve(9);
      this.buf[this.len++] = m | 27;
      for (let shift = 56n; shift >= 0n; shift -= 8n)
        this.buf[this.len++] = Number((v >> shift) & 0xffn);
    }
  }

  uint(value: U64): this {
    this.head(0, value);
    return this;
  }

  bytes(value: Uint8Array): this {
    this.head(2, value.length);
    this.reserve(value.length);
    this.buf.set(value, this.len);
    this.len += value.length;
    return this;
  }

  str(value: string): this {
    const encoded = utf8.encode(value);
    this.head(3, encoded.length);
    this.reserve(encoded.length);
    this.buf.set(encoded, this.len);
    this.len += encoded.length;
    return this;
  }

  array(length: number): this {
    this.head(4, length);
    return this;
  }

  bool(value: boolean): this {
    this.reserve(1);
    this.buf[this.len++] = value ? 0xf5 : 0xf4;
    return this;
  }

  null(): this {
    this.reserve(1);
    this.buf[this.len++] = 0xf6;
    return this;
  }

  /** A derived enum variant: `[index, [fields...]]`; the caller then writes the fields. */
  variant(index: number, fields: number): this {
    return this.array(2).uint(index).array(fields);
  }

  /** The bytes written so far, as a view valid until the next write. */
  finish(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

export type Cbor =
  | U64
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | Cbor[]
  | Map<Cbor, Cbor>;

function normalize(v: bigint): U64 {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(v)
    : v;
}

export class CborReader {
  pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new WireError("truncated CBOR");
  }

  private argument(info: number): bigint {
    if (info < 24) return BigInt(info);
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
    if (size === 0) throw new WireError("indefinite or reserved CBOR length");
    this.need(size);
    let v = 0n;
    for (let i = 0; i < size; i++) v = (v << 8n) | BigInt(this.buf[this.pos++] as number);
    return v;
  }

  private length(info: number): number {
    const n = this.argument(info);
    if (n > BigInt(this.buf.length)) throw new WireError("CBOR length exceeds the payload");
    return Number(n);
  }

  read(): Cbor {
    this.need(1);
    const initial = this.buf[this.pos++] as number;
    const major = initial >> 5;
    const info = initial & 31;
    switch (major) {
      case 0:
        return normalize(this.argument(info));
      case 1:
        return normalize(-1n - this.argument(info));
      case 2: {
        const n = this.length(info);
        this.need(n);
        const out = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return out;
      }
      case 3: {
        const n = this.length(info);
        this.need(n);
        const out = text.decode(this.buf.subarray(this.pos, this.pos + n));
        this.pos += n;
        return out;
      }
      case 4: {
        const n = this.length(info);
        const out: Cbor[] = [];
        for (let i = 0; i < n; i++) out.push(this.read());
        return out;
      }
      case 5: {
        const n = this.length(info);
        const out = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) out.set(this.read(), this.read());
        return out;
      }
      case 6:
        this.argument(info);
        return this.read();
      default:
        return this.simple(info);
    }
  }

  private simple(info: number): Cbor {
    if (info === 20) return false;
    if (info === 21) return true;
    if (info === 22) return null;
    if (info === 23) return undefined;
    if (info === 25 || info === 26 || info === 27) {
      const size = info === 25 ? 2 : info === 26 ? 4 : 8;
      this.need(size);
      const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, size);
      this.pos += size;
      if (size === 4) return view.getFloat32(0);
      if (size === 8) return view.getFloat64(0);
      throw new WireError("half-precision floats are not used by the protocol");
    }
    throw new WireError(`unsupported CBOR simple value ${info}`);
  }

  get done(): boolean {
    return this.pos === this.buf.length;
  }
}

export function decodeCbor(payload: Uint8Array): Cbor {
  const reader = new CborReader(payload);
  const value = reader.read();
  if (!reader.done) throw new WireError("trailing bytes after the payload");
  return value;
}

// ── Typed access to decoded CBOR ──────────────────────────────────────────

function fail(what: string): never {
  throw new WireError(`unexpected ${what}`);
}

export function arr(v: Cbor, what: string): Cbor[] {
  return Array.isArray(v) ? v : fail(what);
}

export function num(v: Cbor, what: string): number {
  return typeof v === "number" ? v : fail(what);
}

/** u64 fields that stay opaque (cursors, ids): exact in either representation. */
export function u64(v: Cbor, what: string): U64 {
  return typeof v === "number" || typeof v === "bigint" ? v : fail(what);
}

export function str(v: Cbor, what: string): string {
  return typeof v === "string" ? v : fail(what);
}

export function flag(v: Cbor | undefined, what: string): boolean {
  return typeof v === "boolean" ? v : fail(what);
}

export function bin(v: Cbor, what: string): Uint8Array {
  return v instanceof Uint8Array ? v : fail(what);
}

/** `ServerPath` and other byte-string text. */
export function pathText(v: Cbor, what: string): string {
  return text.decode(bin(v, what));
}

/** A derived enum `[variant, [fields...]]`. */
export function variant(v: Cbor, what: string): { index: number; fields: Cbor[] } {
  const [index, fields] = arr(v, what);
  return { index: num(index as Cbor, what), fields: arr(fields as Cbor, what) };
}

/** `Option<T>` field: absent (a trailing `None` is left out) and null are both none. */
export function optional(v: Cbor | undefined): Cbor | null {
  return v === undefined || v === null ? null : v;
}

export function sessionIdText(v: Cbor): string {
  return String(u64(v, "session id"));
}

const HEX = "0123456789abcdef";
/** A project / operation uuid as Muxy prints it: 32 lowercase hex digits. */
export function uuidText(v: Cbor): string {
  const b = bin(v, "uuid");
  if (b.length !== 16) fail("uuid length");
  let out = "";
  for (const byte of b) out += HEX.charAt(byte >> 4) + HEX.charAt(byte & 15);
  return out;
}

export function uuidBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new WireError(`not an Atur Terminal uuid: ${hex}`);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomUuid(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

// ── Postcard screen rows ──────────────────────────────────────────────────
// Rows travel as a postcard blob inside a CBOR byte string: varint lengths,
// varint enum variants, one byte per bool, fields in declaration order. The
// layout is frozen (saved sessions store it too).

export type MuxyColor = "Default" | { Indexed: number } | { Rgb: [number, number, number] };

export interface MuxyStyle {
  fg: MuxyColor;
  bg: MuxyColor;
  bold: boolean;
  italic: boolean;
  /** None | Single | Double | Curly | Dotted | Dashed */
  underline: string;
  underline_color: MuxyColor;
  invisible: boolean;
  overline: boolean;
  inverse: boolean;
  strikethrough: boolean;
  faint: boolean;
}

export interface MuxyRun {
  text: string;
  style: Partial<MuxyStyle>;
}

export interface MuxyRow {
  index: number;
  runs: MuxyRun[];
}

const UNDERLINES = ["None", "Single", "Double", "Curly", "Dotted", "Dashed"];

class Postcard {
  private pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  private byte(): number {
    if (this.pos >= this.buf.length) throw new WireError("truncated screen rows");
    return this.buf[this.pos++] as number;
  }

  varint(): number {
    let out = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.byte();
      out += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return out;
    }
    throw new WireError("screen row varint is too long");
  }

  private bool(): boolean {
    const b = this.byte();
    if (b > 1) throw new WireError("bad boolean in screen rows");
    return b === 1;
  }

  private string(): string {
    const n = this.varint();
    if (this.pos + n > this.buf.length) throw new WireError("truncated screen rows");
    const out = text.decode(this.buf.subarray(this.pos, this.pos + n));
    this.pos += n;
    return out;
  }

  private color(): MuxyColor {
    switch (this.varint()) {
      case 0:
        return "Default";
      case 1:
        return { Indexed: this.byte() };
      case 2:
        return { Rgb: [this.byte(), this.byte(), this.byte()] };
      default:
        throw new WireError("unknown colour in screen rows");
    }
  }

  private style(): MuxyStyle {
    const fg = this.color();
    const bg = this.color();
    const bold = this.bool();
    const italic = this.bool();
    const underline = UNDERLINES[this.varint()] ?? fail("underline style");
    const underline_color = this.color();
    return {
      fg,
      bg,
      bold,
      italic,
      underline,
      underline_color,
      invisible: this.bool(),
      overline: this.bool(),
      inverse: this.bool(),
      strikethrough: this.bool(),
      faint: this.bool(),
    };
  }

  rows(): MuxyRow[] {
    const count = this.varint();
    const rows: MuxyRow[] = [];
    for (let i = 0; i < count; i++) {
      const index = this.varint();
      const runCount = this.varint();
      const runs: MuxyRun[] = [];
      for (let r = 0; r < runCount; r++) {
        const runText = this.string();
        this.varint(); // cell width
        runs.push({ text: runText, style: this.style() });
      }
      rows.push({ index, runs });
    }
    if (this.pos !== this.buf.length) throw new WireError("trailing bytes after screen rows");
    return rows;
  }
}

export function decodeRows(blob: Cbor, what: string): MuxyRow[] {
  return new Postcard(bin(blob, what)).rows();
}

// ── Frames ────────────────────────────────────────────────────────────────

export interface Message {
  channel: number;
  kind: number;
  /** Decoded CBOR field array; raw bytes for `Input`. */
  fields: Cbor[] | Uint8Array;
}

/** One frame: header + CBOR payload built by `body`. */
export function encodeFrame(channel: number, kind: number, payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_FRAME - HEADER_LEN) throw new WireError("frame too large");
  const out = new Uint8Array(HEADER_LEN + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length + HEADER_LEN - 4, true);
  view.setUint16(4, PROTOCOL_VERSION, true);
  view.setUint32(6, channel, true);
  out[10] = kind;
  out.set(payload, HEADER_LEN);
  return out;
}

/** Splits a byte stream into messages; frames from newer builds (unknown kinds) are skipped. */
export class FrameParser {
  private buf: Uint8Array = new Uint8Array(0);

  /** Appends `chunk` and returns every complete message now available. */
  push(chunk: Uint8Array): Message[] {
    if (this.buf.length === 0) this.buf = chunk;
    else {
      const joined = new Uint8Array(this.buf.length + chunk.length);
      joined.set(this.buf);
      joined.set(chunk, this.buf.length);
      this.buf = joined;
    }
    const out: Message[] = [];
    let offset = 0;
    while (this.buf.length - offset >= HEADER_LEN) {
      const view = new DataView(this.buf.buffer, this.buf.byteOffset + offset, HEADER_LEN);
      const length = view.getUint32(0, true);
      if (length < HEADER_LEN - 4 || length > MAX_FRAME - 4)
        throw new WireError("bad frame length");
      const total = length + 4;
      if (this.buf.length - offset < total) break;
      const version = view.getUint16(4, true);
      const channel = view.getUint32(6, true);
      const kind = view.getUint8(10);
      const payload = this.buf.subarray(offset + HEADER_LEN, offset + total);
      offset += total;
      if (version !== PROTOCOL_VERSION) throw new WireError(`unsupported frame version ${version}`);
      if (kind & 0xc0) throw new WireError(`frame flags set (${kind})`);
      if (kind === Kind.Input) {
        out.push({ channel, kind, fields: payload.slice() });
        continue;
      }
      if (!Object.values(Kind).includes(kind as never)) continue;
      out.push({ channel, kind, fields: arr(decodeCbor(payload), "payload") });
    }
    this.buf = offset === this.buf.length ? new Uint8Array(0) : this.buf.slice(offset);
    return out;
  }
}

// ── Messages the client sends ─────────────────────────────────────────────

function message(channel: number, kind: number, write: (w: CborWriter) => void): Uint8Array {
  const w = new CborWriter();
  write(w);
  return encodeFrame(channel, kind, w.finish());
}

export function hello(): Uint8Array {
  return message(CONTROL, Kind.Hello, (w) => w.array(1).array(1).uint(PROTOCOL_VERSION));
}

function request(id: number, write: (w: CborWriter) => void): Uint8Array {
  return message(CONTROL, Kind.Request, (w) => {
    w.array(2).uint(id);
    write(w);
  });
}

function sessionNumber(session: string): bigint {
  if (!/^[1-9][0-9]{0,19}$/.test(session)) throw new WireError(`invalid session id: ${session}`);
  return BigInt(session);
}

export const requests = {
  listSessions: (id: number) => request(id, (w) => w.variant(Req.ListSessions, 0)),
  readCatalog: (id: number, after: string | null, revision: U64 | null) =>
    request(id, (w) => {
      w.variant(Req.ReadCatalog, 2);
      if (after === null) w.null();
      else w.bytes(uuidBytes(after));
      if (revision === null) w.null();
      else w.uint(revision);
    }),
  readActivity: (id: number) => request(id, (w) => w.variant(Req.ReadActivity, 0)),
  acknowledgeActivity: (id: number, events: readonly string[]) =>
    request(id, (w) => {
      w.variant(Req.AcknowledgeActivity, 1).array(events.length);
      for (const e of events) w.uint(BigInt(e));
    }),
  syncSessionReferences: (id: number, sessions: readonly string[]) =>
    request(id, (w) => {
      w.variant(Req.SyncSessionReferences, 3).null().uint(0).array(sessions.length);
      for (const s of sessions) w.uint(sessionNumber(s));
    }),
  attachWithoutResize: (id: number, session: string) =>
    request(id, (w) => {
      w.variant(Req.AttachWithoutResize, 1).uint(sessionNumber(session));
    }),
  detach: (id: number, channel: number) =>
    request(id, (w) => {
      w.variant(Req.Detach, 1).uint(channel);
    }),
  resize: (id: number, channel: number, cols: number, rows: number) =>
    request(id, (w) => {
      w.variant(Req.Resize, 2).uint(channel).array(2).uint(cols).uint(rows);
    }),
  historyPage: (id: number, channel: number, before: U64, maxRows: number) =>
    request(id, (w) => {
      w.variant(Req.HistoryPage, 3).uint(channel).uint(before).uint(maxRows);
    }),
  writeInput: (id: number, channel: number, bytes: Uint8Array) =>
    request(id, (w) => {
      w.variant(Req.WriteInput, 2).uint(channel).bytes(bytes);
    }),
  endSession: (id: number, session: string) =>
    request(id, (w) => {
      w.variant(Req.EndSession, 1).uint(sessionNumber(session));
    }),
  createSession: (
    id: number,
    project: string,
    operation: string,
    directory: string,
    cols: number,
    rows: number,
  ) =>
    request(id, (w) => {
      w.variant(Req.CreateSession, 4)
        .bytes(uuidBytes(project))
        .bytes(uuidBytes(operation))
        .bytes(utf8.encode(directory))
        .array(2)
        .uint(cols)
        .uint(rows);
    }),
  /** `MutateProject(Create(ProjectDescriptor))`. */
  createProject: (
    id: number,
    operation: string,
    project: { id: string; directory: string; name: string; color: string },
  ) =>
    request(id, (w) => {
      w.variant(Req.MutateProject, 1).array(2).bytes(uuidBytes(operation));
      w.variant(0, 1);
      w.array(9)
        .bytes(uuidBytes(project.id))
        .bool(false)
        .bytes(utf8.encode(project.directory))
        .str(project.name)
        .null()
        .null()
        .str(project.color)
        .null()
        .null();
    }),
  /** A project's sessions, terminals and agent threads; `after` pages, `revision` pins the list. */
  listProjectSessions: (id: number, project: string, after: string | null, revision: U64 | null) =>
    request(id, (w) => {
      fields(w, Req.ListProjectSessions, [
        (x) => x.bytes(uuidBytes(project)),
        after === null ? null : (x) => x.uint(sessionNumber(after)),
        revision === null ? null : (x) => x.uint(revision),
      ]);
    }),
  /**
   * `Git { project: root, action: Worktree(WorktreeIntent { operation,
   * action: Create { project, directory, branch, base: Some(base) }, options: None }) }`:
   * a new branch from `base` checked out in `directory`, registered as worktree
   * project `project` under `root`. No hooks run (options None).
   */
  gitWorktreeCreate: (id: number, root: string, create: WorktreeCreate) =>
    request(id, (w) => {
      w.variant(Req.Git, 1).array(2).bytes(uuidBytes(root));
      w.variant(GitAct.Worktree, 1).array(2).bytes(uuidBytes(create.operation));
      w.variant(0, 4)
        .bytes(uuidBytes(create.project))
        .bytes(utf8.encode(create.directory))
        .str(create.branch)
        .str(create.base);
    }),
  agentListAgents: (id: number) => agent(id, AgentReq.ListAgents, []),
  agentStart: (id: number, start: StartThread) =>
    agent(id, AgentReq.Start, [
      (x) => {
        const opt = (value: string | null) =>
          value === null ? null : (y: CborWriter) => y.str(value);
        fields(x, null, [
          (y) => y.bytes(uuidBytes(start.project)),
          (y) => y.bytes(uuidBytes(start.operation)),
          (y) => y.bytes(utf8.encode(start.directory)),
          (y) => y.uint(start.provider),
          opt(start.model),
          (y) => y.uint(start.access),
          opt(start.resume),
          opt(start.prompt),
          start.link ? (y) => writeLink(y, start.link!) : null,
        ]);
      },
    ]),
  agentOpen: (id: number, session: string, recent: number, after: U64 | null) =>
    agent(id, AgentReq.Open, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.uint(recent),
      after === null ? null : (x) => x.uint(after),
    ]),
  agentHistory: (id: number, session: string, before: U64, max: number) =>
    agent(id, AgentReq.History, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.uint(before),
      (x) => x.uint(max),
    ]),
  /**
   * `Prompt { session, text, images, steer }`. Trailing defaults are left out as
   * Muxy does, so a plain prompt is what servers before 2.3.0 read; `steer`
   * sends it into the running turn instead of the queue.
   */
  agentPrompt: (id: number, session: string, text: string, steer = false) =>
    agent(id, AgentReq.Prompt, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.str(text),
      ...(steer ? [(x: CborWriter) => x.array(0), (x: CborWriter) => x.bool(true)] : []),
    ]),
  /** `ListThreads`: every thread of every project (servers from 2.3.0). */
  agentListThreads: (id: number) => agent(id, AgentReq.ListThreads, []),
  /** `AnswerQuestion { session, question, answers }`; `answers` null declines. */
  agentAnswerQuestion: (
    id: number,
    session: string,
    question: string,
    answers: QuestionAnswerWire[] | null,
  ) =>
    agent(id, AgentReq.AnswerQuestion, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.str(question),
      answers === null
        ? null
        : (x) => {
            x.array(answers.length);
            for (const a of answers) {
              fields(x, null, [
                (y) => {
                  y.array(a.selected.length);
                  for (const label of a.selected) y.str(label);
                },
                a.text === null ? null : (y) => y.str(a.text!),
              ]);
            }
          },
    ]),
  /** `Configure { session, settings }`: the whole `ThreadSettings`, `plan` left out when off. */
  agentConfigure: (id: number, session: string, settings: ThreadSettingsWire) =>
    agent(id, AgentReq.Configure, [
      (x) => x.uint(sessionNumber(session)),
      (x) => {
        x.array(settings.plan ? 5 : 4);
        if (settings.model === null) x.null();
        else x.str(settings.model);
        if (settings.effort === null) x.null();
        else x.str(settings.effort);
        x.bool(settings.fast).uint(settings.access);
        if (settings.plan) x.bool(true);
      },
    ]),
  /** `Queued { session, id, action }` with a unit `QueueAction` (`[1, []]` remove, `[2, []]` send). */
  agentQueued: (id: number, session: string, prompt: U64, action: QueueActionName) =>
    agent(id, AgentReq.Queued, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.uint(prompt),
      (x) => x.variant(QueueActionNumber[action], 0),
    ]),
  /** `Rewind { session, prompt, restore_files, text }`; trailing defaults left out. */
  agentRewind: (
    id: number,
    session: string,
    prompt: U64,
    restoreFiles: boolean,
    text: string | null,
  ) =>
    agent(id, AgentReq.Rewind, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.uint(prompt),
      ...(restoreFiles || text !== null ? [(x: CborWriter) => x.bool(restoreFiles)] : []),
      ...(text !== null ? [(x: CborWriter) => x.str(text)] : []),
    ]),
  /** `GoOn(session)`: lets held prompts and reports in again and resumes the queue. */
  agentGoOn: (id: number, session: string) =>
    agent(id, AgentReq.GoOn, [(x) => x.uint(sessionNumber(session))]),
  agentInterrupt: (id: number, session: string) =>
    agent(id, AgentReq.Interrupt, [(x) => x.uint(sessionNumber(session))]),
  agentAnswer: (id: number, session: string, approval: string, decision: number) =>
    agent(id, AgentReq.Answer, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.str(approval),
      (x) => x.uint(decision),
    ]),
  /** `SetLink { session, link }`: links the thread to an issue, or unlinks it with null. */
  agentSetLink: (id: number, session: string, link: ThreadLinkWire | null) =>
    agent(id, AgentReq.SetLink, [
      (x) => x.uint(sessionNumber(session)),
      link === null ? null : (x) => writeLink(x, link),
    ]),
  /** `Blob { session, hash, thumbnail, offset }`: up to 1 MiB of a thread's image (WebP). */
  agentBlob: (id: number, session: string, hash: string, thumbnail: boolean, offset: number) =>
    agent(id, AgentReq.Blob, [
      (x) => x.uint(sessionNumber(session)),
      (x) => x.str(hash),
      (x) => x.bool(thumbnail),
      (x) => x.uint(offset),
    ]),
};

/** `QuestionAnswer` = `[selected, text?]`. */
export interface QuestionAnswerWire {
  selected: string[];
  text: string | null;
}

/** `ThreadSettings` = `[model, effort, fast, access, plan]`; `access` is its `AgentAccess` number. */
export interface ThreadSettingsWire {
  model: string | null;
  effort: string | null;
  fast: boolean;
  access: number;
  plan: boolean;
}

/** `ThreadLink` = `[label, title, url]`. */
function writeLink(w: CborWriter, link: ThreadLinkWire): void {
  w.array(3).str(link.label).str(link.title).str(link.url);
}

/** `WorktreeAction::Create` with a new project id and a base. */
export interface WorktreeCreate {
  operation: string;
  /** The new worktree project's id. */
  project: string;
  /** Absolute; must not exist yet. */
  directory: string;
  branch: string;
  /** A ref or commit the server checks with `rev-parse --verify <base>^{commit}`. */
  base: string;
}

/** `StartThread`; enum fields are their wire numbers (`AgentProvider`, `AgentAccess`). */
export interface StartThread {
  project: string;
  operation: string;
  directory: string;
  provider: number;
  model: string | null;
  access: number;
  resume: string | null;
  prompt: string | null;
  /** Field #8: what the thread works on (an Atur issue); absent = none. */
  link?: ThreadLinkWire | null;
}

/** `ThreadLink`: what a thread works on outside it, such as an issue. */
export interface ThreadLinkWire {
  /** A short name such as the issue key (`ATUR-11`): 1 to 64 bytes. */
  label: string;
  /** Up to 512 bytes. */
  title: string;
  /** Always `https://`, up to 2048 bytes. */
  url: string;
}

type FieldWriter = ((w: CborWriter) => unknown) | null;

/**
 * A struct (`variant` null) or a derived enum variant's fields. `null` is a
 * `None`: written as null between fields, left out at the end, as Muxy does.
 */
function fields(w: CborWriter, variant: number | null, values: FieldWriter[]): void {
  let n = values.length;
  while (n > 0 && values[n - 1] === null) n--;
  if (variant === null) w.array(n);
  else w.variant(variant, n);
  for (const write of values.slice(0, n)) {
    if (write === null) w.null();
    else write(w);
  }
}

/** `RequestBody::Agent(AgentRequest::<variant>(...))`. */
function agent(id: number, variant: number, values: FieldWriter[]): Uint8Array {
  return request(id, (w) => {
    w.variant(Req.Agent, 1);
    fields(w, variant, values);
  });
}

/** `FrameAck`: tells the server a pushed frame was consumed (it stops sending without acks). */
export function frameAck(channel: number, seq: U64): Uint8Array {
  return message(CONTROL, Kind.FrameAck, (w) => w.array(2).uint(channel).uint(seq));
}

export interface KeyEvent {
  /** Logical character or lowercase key name: enter, up, pageup, f1, ... */
  key: string;
  /** Bit set: 1 shift, 2 alt, 4 ctrl, 8 super. */
  modifiers: number;
  /** Text the key types (printable keys without ctrl/alt/super); empty otherwise. */
  text: string;
  /** The unshifted Unicode scalar of a character key, else 0. */
  unshiftedCodepoint: number;
}

/**
 * `TerminalInput::Key`: the server encodes it with the terminal's own key modes.
 *
 * `option_as_alt` is always true. The bridge sends logical keys (`alt+x`), never
 * a Mac keyboard's Option layer, so Alt must reach the program as Meta (ESC x).
 * Servers on macOS honour the flag (false lets Option compose a character, and a
 * key event without text then types nothing); other platforms ignore it.
 */
export function keyFrame(channel: number, event: KeyEvent): Uint8Array {
  return message(channel, Kind.TerminalInput, (w) => {
    w.array(1).variant(0, 1);
    w.array(7)
      .str(event.key)
      .variant(0, 0)
      .uint(event.modifiers)
      .uint(0)
      .str(event.text)
      .uint(event.unshiftedCodepoint)
      .bool(true);
  });
}

/** `TerminalInput::Paste`: the server adds bracketed-paste markers when the program enabled them. */
export function pasteFrame(channel: number, bytes: Uint8Array): Uint8Array {
  return message(channel, Kind.TerminalInput, (w) => {
    w.array(1).variant(1, 1).bytes(bytes);
  });
}

// ── Messages the client reads ─────────────────────────────────────────────

export interface ServerHello {
  versions: number[];
  /** Server release, e.g. "2.2.0". */
  version: string;
  features: number[];
}

export function parseHelloReply(fields: Cbor[]): ServerHello {
  const versions = arr(fields[0] as Cbor, "hello versions").map((v) => num(v, "version"));
  const server = arr(fields[1] as Cbor, "server info");
  const build = arr(server[0] as Cbor, "build info");
  const features = arr(fields[2] as Cbor, "features").map((v) => num(v, "feature"));
  return { versions, version: str(build[0] as Cbor, "server version"), features };
}

export interface ProtocolError {
  code: number;
  message: string;
}

export function parseError(fields: Cbor[]): ProtocolError {
  return {
    code: num(fields[0] as Cbor, "error code"),
    message: str(fields[1] as Cbor, "error message"),
  };
}

export interface SessionInfo {
  project: string;
  id: string;
  directory: string;
}

function sessionInfo(v: Cbor): SessionInfo {
  const f = arr(v, "session info");
  return {
    project: uuidText(f[0] as Cbor),
    id: sessionIdText(f[1] as Cbor),
    directory: pathText(f[2] as Cbor, "session directory"),
  };
}

export interface ProjectInfo {
  id: string;
  name: string;
  directory: string;
  home: boolean;
  /** `#rrggbb` */
  color: string;
  /** The repository project a worktree project belongs to; absent for top-level ones. */
  parent?: string | null;
}

/** `ProjectDescriptor` = `[id, home, directory, name, icon, logo, color, kind, parent_id]`. */
function projectInfo(p: Cbor): ProjectInfo {
  const f = arr(p, "project");
  const parent = optional(f[8]);
  return {
    id: uuidText(f[0] as Cbor),
    home: flag(f[1], "project home"),
    directory: pathText(f[2] as Cbor, "project directory"),
    name: str(f[3] as Cbor, "project name"),
    color: str(f[6] as Cbor, "project color"),
    parent: parent === null ? null : uuidText(parent),
  };
}

export interface CatalogPage {
  revision: U64;
  projects: ProjectInfo[];
  /** Last project of this page when more follow. */
  next: string | null;
}

export interface Process {
  name: string;
  isShell: boolean;
}

export interface SessionMeta {
  title: string;
  /** The session's live working directory. */
  directory: string;
  process: Process | null;
}

function process(v: Cbor | undefined): Process | null {
  const f = optional(v);
  if (f === null) return null;
  const p = arr(f, "foreground process");
  return { name: str(p[0] as Cbor, "process name"), isShell: flag(p[1], "process is_shell") };
}

export function parseSessionMetadata(fields: Cbor[]): { session: string; meta: SessionMeta } {
  const meta = arr(fields[1] as Cbor, "session metadata");
  return {
    session: sessionIdText(fields[0] as Cbor),
    meta: {
      title: str(meta[0] as Cbor, "title"),
      directory: pathText(meta[1] as Cbor, "directory"),
      process: process(meta[2]),
    },
  };
}

export interface AgentActivity {
  session: string;
  /** `AgentProvider` number. */
  provider: number;
  /** `AgentState` number: 0 unknown, 1 idle, 2 working, 3 blocked, 4 done (finished, not yet looked at). */
  state: number;
}

/** An unread indicator: `kind` 0 needs attention, 1 completed. The server keeps one per session. */
export interface ActivityEvent {
  id: string;
  session: string;
  kind: number;
  read: boolean;
}

export interface ActivitySnapshot {
  revision: U64;
  agents: AgentActivity[];
  events: ActivityEvent[];
}

export interface ScreenSnapshot {
  size: { cols: number; rows: number };
  rows: MuxyRow[];
}

export interface Attached extends ScreenSnapshot {
  channel: number;
  title: string;
  directory: string;
  process: Process | null;
  /** Newest scrollback rows above the screen, oldest first. */
  history: MuxyRow[];
  /** Cursor for the next older history page; null at the top. */
  historyCursor: U64 | null;
  historyTotal: number;
}

export interface HistoryPage {
  rows: MuxyRow[];
  next: U64 | null;
  /** History rows held now, whatever this page returned. */
  total: number;
  screen: ScreenSnapshot | null;
}

function size(v: Cbor): { cols: number; rows: number } {
  const f = arr(v, "size");
  return { cols: num(f[0] as Cbor, "cols"), rows: num(f[1] as Cbor, "rows") };
}

function screenOf(v: Cbor): ScreenSnapshot {
  // SavedScreen: graphics, size, rows, cursor, reason
  const f = arr(v, "saved screen");
  return { size: size(f[1] as Cbor), rows: decodeRows(f[2] as Cbor, "screen rows") };
}

// ── Agent threads ─────────────────────────────────────────────────────────

/**
 * A C-like open enum: a bare number. A newer build may write an unknown
 * variant with a value as `[number, value]`; only its number is kept.
 */
export function openNumber(v: Cbor | undefined, what: string): number {
  if (Array.isArray(v)) return num(v[0] as Cbor, what);
  return num(v as Cbor, what);
}

/** A project's session as `ListProjectSessions` reports it; `thread` is set for agent threads. */
export interface ProjectSession {
  info: SessionInfo;
  /** `SessionStatus`: 0 starting, 1 live, 2 ended, 3 unavailable. */
  status: number;
  attached: boolean;
  thread: { provider: number; title: string } | null;
}

export interface ProjectSessionsPage {
  revision: U64;
  sessions: ProjectSession[];
  /** Last session of this page when more follow. */
  next: string | null;
}

export interface AgentOption {
  provider: number;
  available: boolean;
  reason: string | null;
  /** Field #3: the models to choose from, the default first; empty when absent. */
  models: AgentModelWire[];
  /** Field #5: its threads can run in plan mode. */
  plan: boolean;
  /** Field #6 (`AgentHistory`): rewinding to before a prompt, forking a turn. */
  history: { rewind: boolean; fork: boolean };
}

/** `AgentModel` = `[id, label, efforts, default_effort, fast]`. */
export interface AgentModelWire {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string | null;
  fast: boolean;
}

/** `ThreadListing` (`AgentReply::Threads`); fields from #6 on are absent from servers before them. */
export interface ThreadListingWire {
  session: string;
  project: string;
  provider: number;
  title: string;
  /** Unix milliseconds of its latest record; 0 when unknown. */
  updated: number;
  /** `AgentState` number. */
  state: number;
  /** Tasks its agent runs in the background. */
  background: number;
  /** The thread that delegated to it. */
  parent: string | null;
  /** `PullRequestBadge`: enum fields as their wire numbers. */
  pullRequest: { number: number; state: number; checks: number | null } | null;
}

/** `ThreadRecord`; the event stays CBOR (see thread-json.ts). */
export interface ThreadRecordWire {
  seq: U64;
  time: U64;
  event: Cbor;
}

export interface ApprovalWire {
  id: string;
  /** `ToolKind` number. */
  kind: number;
  title: string;
  item: string | null;
  canAllowForSession: boolean;
}

export interface ThreadInfoWire {
  provider: number;
  title: string;
  /** `AgentState` number. */
  state: number;
  agentSession: string | null;
  model: string | null;
  pending: ApprovalWire[];
  /** Field #6: the terminal session the conversation was handed to; prompts are refused meanwhile. */
  terminal: string | null;
  /** Field #7: what the thread works on. */
  link: ThreadLinkWire | null;
  /**
   * Fields #8 on (Atur Terminal 2.3.0), kept as CBOR for thread-json.ts:
   * #8 settings, #9 queue, #12 pending questions, #13 background, #15 held.
   * Undefined when an older server's shorter array leaves them out.
   */
  settings?: Cbor;
  queue?: Cbor;
  pendingQuestions?: Cbor;
  background?: Cbor;
  held?: Cbor;
}

export interface ThreadOpenedWire {
  channel: number;
  info: ThreadInfoWire;
  records: ThreadRecordWire[];
  moreBefore: boolean;
  restart: U64 | null;
}

export type AgentReply =
  | { type: "agents"; agents: AgentOption[] }
  | { type: "started"; session: SessionInfo }
  | { type: "opened"; opened: ThreadOpenedWire }
  | { type: "page"; records: ThreadRecordWire[]; moreBefore: boolean }
  | { type: "accepted" }
  /** A piece of an image: `bytes` from `offset` of `total`. */
  | { type: "blob"; offset: number; total: number; bytes: Uint8Array }
  | { type: "threads"; threads: ThreadListingWire[] }
  /** A reply variant from a newer build. */
  | { type: "unknown"; index: number };

function optionalText(v: Cbor | undefined, what: string): string | null {
  const o = optional(v);
  return o === null ? null : str(o, what);
}

export function parseApproval(v: Cbor): ApprovalWire {
  const f = arr(v, "approval");
  return {
    id: str(f[0] as Cbor, "approval id"),
    kind: openNumber(f[1], "tool kind"),
    title: str(f[2] as Cbor, "approval title"),
    item: optionalText(f[3], "approval item"),
    canAllowForSession: flag(f[4], "can_allow_for_session"),
  };
}

export function parseThreadRecords(v: Cbor): ThreadRecordWire[] {
  return arr(v, "thread records").map((r) => {
    const f = arr(r, "thread record");
    return {
      seq: u64(f[0] as Cbor, "record seq"),
      time: u64(f[1] as Cbor, "record time"),
      event: f[2] as Cbor,
    };
  });
}

function parseThreadInfo(v: Cbor): ThreadInfoWire {
  const f = arr(v, "thread info");
  return {
    provider: openNumber(f[0], "provider"),
    title: str(f[1] as Cbor, "thread title"),
    state: openNumber(f[2], "agent state"),
    agentSession: optionalText(f[3], "agent session"),
    model: optionalText(f[4], "model"),
    pending: (f[5] === undefined ? [] : arr(f[5], "pending approvals")).map(parseApproval),
    terminal: optionalSession(f[6]),
    link: parseLink(f[7]),
    settings: f[8],
    queue: f[9],
    pendingQuestions: f[12],
    background: f[13],
    held: f[15],
  };
}

/** A field read leniently: a value a newer or broken server sent wrong reads as `fallback`. */
function lenient<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof WireError) return fallback;
    throw e;
  }
}

function parseModel(v: Cbor): AgentModelWire {
  const m = arr(v, "agent model");
  return {
    id: str(m[0] as Cbor, "model id"),
    label: str(m[1] as Cbor, "model label"),
    efforts: (m[2] === undefined ? [] : arr(m[2], "model efforts")).map((e) =>
      str(e, "model effort"),
    ),
    defaultEffort: optionalText(m[3], "default effort"),
    fast: m[4] === true,
  };
}

function parseAgentOption(a: Cbor): AgentOption {
  const o = arr(a, "agent option");
  const history = lenient(() => (o[6] === undefined ? [] : arr(o[6], "agent history")), []);
  return {
    provider: openNumber(o[0], "provider"),
    available: flag(o[1], "agent available"),
    reason: optionalText(o[2], "agent reason"),
    models: lenient(
      () => (o[3] === undefined ? [] : arr(o[3], "agent models").map(parseModel)),
      [],
    ),
    plan: o[5] === true,
    history: { rewind: history[0] === true, fork: history[1] === true },
  };
}

function parseListing(v: Cbor): ThreadListingWire {
  const f = arr(v, "thread listing");
  const parent = optional(f[7]);
  const badge = lenient(() => {
    const b = optional(f[8]);
    if (b === null) return null;
    const g = arr(b, "pull request badge");
    const checks = optional(g[2]);
    return {
      number: Number(u64(g[0] as Cbor, "pull request number")),
      state: openNumber(g[1], "pull request state"),
      checks: checks === null ? null : openNumber(checks, "check state"),
    };
  }, null);
  return {
    session: sessionIdText(f[0] as Cbor),
    project: uuidText(f[1] as Cbor),
    provider: openNumber(f[2], "provider"),
    title: str(f[3] as Cbor, "thread title"),
    updated: Number(u64(f[4] as Cbor, "thread updated")),
    state: openNumber(f[5], "agent state"),
    background: f[6] === undefined ? 0 : Number(u64(f[6], "background")),
    parent: parent === null ? null : sessionIdText(parent),
    pullRequest: badge,
  };
}

function optionalSession(v: Cbor | undefined): string | null {
  const o = optional(v);
  return o === null ? null : sessionIdText(o);
}

/** An `Option<ThreadLink>`: `[label, title, url]` or null/absent. */
export function parseLink(v: Cbor | undefined): ThreadLinkWire | null {
  const o = optional(v);
  if (o === null) return null;
  const f = arr(o, "thread link");
  return {
    label: str(f[0] as Cbor, "link label"),
    title: str(f[1] as Cbor, "link title"),
    url: str(f[2] as Cbor, "link url"),
  };
}

function parseAgentReply(v: Cbor): AgentReply {
  const { index, fields: f } = variant(v, "agent reply");
  switch (index) {
    case 0:
      return { type: "agents", agents: arr(f[0] as Cbor, "agents").map(parseAgentOption) };
    case 1:
      return { type: "started", session: sessionInfo(f[0] as Cbor) };
    case 2: {
      const o = arr(f[0] as Cbor, "thread opened");
      const restart = optional(o[4]);
      return {
        type: "opened",
        opened: {
          channel: num(o[0] as Cbor, "thread channel"),
          info: parseThreadInfo(o[1] as Cbor),
          records: parseThreadRecords(o[2] as Cbor),
          moreBefore: flag(o[3], "more_before"),
          restart: restart === null ? null : u64(restart, "restart"),
        },
      };
    }
    case 3: {
      const p = arr(f[0] as Cbor, "thread page");
      return {
        type: "page",
        records: parseThreadRecords(p[0] as Cbor),
        moreBefore: flag(p[1], "more_before"),
      };
    }
    case 4:
      return { type: "accepted" };
    case 5: {
      const c = arr(f[0] as Cbor, "blob chunk");
      return {
        type: "blob",
        offset: Number(u64(c[0] as Cbor, "blob offset")),
        total: Number(u64(c[1] as Cbor, "blob total")),
        bytes: bin(c[2] as Cbor, "blob bytes"),
      };
    }
    case 8:
      return { type: "threads", threads: arr(f[0] as Cbor, "threads").map(parseListing) };
    default:
      return { type: "unknown", index };
  }
}

function parseProjectSessions(v: Cbor): ProjectSessionsPage {
  const p = arr(v, "project sessions");
  const next = optional(p[2]);
  return {
    revision: u64(p[0] as Cbor, "sessions revision"),
    sessions: arr(p[1] as Cbor, "sessions").map((s): ProjectSession => {
      const f = arr(s, "project session");
      const thread = optional(f[4]);
      const t = thread === null ? null : arr(thread, "thread summary");
      return {
        info: sessionInfo(f[0] as Cbor),
        status: openNumber(f[1], "session status"),
        attached: f[3] === true,
        thread:
          t === null
            ? null
            : { provider: openNumber(t[0], "provider"), title: str(t[1] as Cbor, "thread title") },
      };
    }),
    next: next === null ? null : sessionIdText(next),
  };
}

export type Reply =
  | { type: "sessions"; sessions: SessionInfo[] }
  | { type: "projectSessions"; page: ProjectSessionsPage }
  | { type: "agent"; reply: AgentReply }
  | { type: "catalog"; page: CatalogPage }
  | { type: "created"; session: SessionInfo }
  | { type: "attached"; attached: Attached }
  | { type: "history"; page: HistoryPage }
  | { type: "activity"; activity: ActivitySnapshot }
  /** `GitReply::Project` / `WorktreeSetupFailed` (project set), any other Git reply (null). */
  | { type: "git"; project: ProjectInfo | null; setupError: string | null }
  | { type: "error"; error: ProtocolError }
  | { type: "ok"; variant: number };

export function parseReply(body: Cbor): Reply {
  const { index, fields } = variant(body, "reply");
  switch (index) {
    case Rep.Sessions:
      return {
        type: "sessions",
        sessions: arr(fields[0] as Cbor, "sessions").map(sessionInfo),
      };
    case Rep.Catalog: {
      const page = arr(fields[0] as Cbor, "catalog page");
      const projects = arr(page[3] as Cbor, "projects").map(projectInfo);
      const next = optional(page[4]);
      return {
        type: "catalog",
        page: {
          revision: u64(page[2] as Cbor, "catalog revision"),
          projects,
          next: next === null ? null : uuidText(next),
        },
      };
    }
    case Rep.ProjectSessions:
      return { type: "projectSessions", page: parseProjectSessions(fields[0] as Cbor) };
    case Rep.Agent:
      return { type: "agent", reply: parseAgentReply(fields[0] as Cbor) };
    case Rep.Git: {
      const git = variant(fields[0] as Cbor, "git reply");
      if (git.index === GitRep.Project) {
        return { type: "git", project: projectInfo(git.fields[0] as Cbor), setupError: null };
      }
      if (git.index === GitRep.WorktreeSetupFailed) {
        return {
          type: "git",
          project: projectInfo(git.fields[0] as Cbor),
          setupError: str(git.fields[1] as Cbor, "setup error"),
        };
      }
      return { type: "git", project: null, setupError: null };
    }
    case Rep.SessionCreated:
      return { type: "created", session: sessionInfo(fields[0] as Cbor) };
    case Rep.Attached: {
      const s = arr(fields[0] as Cbor, "attach snapshot");
      const cursor = optional(s[10]);
      return {
        type: "attached",
        attached: {
          channel: num(s[2] as Cbor, "channel"),
          size: size(s[3] as Cbor),
          rows: decodeRows(s[4] as Cbor, "screen rows"),
          title: str(s[7] as Cbor, "title"),
          directory: pathText(s[8] as Cbor, "directory"),
          process: process(fields[1]),
          history: decodeRows(s[9] as Cbor, "history rows"),
          historyCursor: cursor === null ? null : u64(cursor, "history cursor"),
          historyTotal: Number(u64(s[11] as Cbor, "history total")),
        },
      };
    }
    case Rep.HistoryPage: {
      const p = arr(fields[0] as Cbor, "history page");
      const next = optional(p[2]);
      const screen = optional(p[4]);
      return {
        type: "history",
        page: {
          rows: decodeRows(p[1] as Cbor, "history rows"),
          next: next === null ? null : u64(next, "history cursor"),
          total: Number(u64(p[3] as Cbor, "history total")),
          screen: screen === null ? null : screenOf(screen),
        },
      };
    }
    case Rep.Activity: {
      const a = arr(fields[0] as Cbor, "activity");
      return {
        type: "activity",
        activity: {
          revision: u64(a[0] as Cbor, "activity revision"),
          agents: arr(a[1] as Cbor, "agents").map((x): AgentActivity => {
            const f = arr(x, "agent");
            return {
              session: sessionIdText(f[0] as Cbor),
              provider: num(f[2] as Cbor, "provider"),
              state: num(f[3] as Cbor, "agent state"),
            };
          }),
          events: (a[2] === undefined ? [] : arr(a[2], "events")).map((x): ActivityEvent => {
            const f = arr(x, "event");
            return {
              id: u64(f[0] as Cbor, "event id").toString(),
              session: sessionIdText(f[1] as Cbor),
              kind: num(f[5] as Cbor, "event kind"),
              read: f[6] === true,
            };
          }),
        },
      };
    }
    case Rep.Error:
      return { type: "error", error: parseError(arr(fields[0] as Cbor, "error")) };
    default:
      return { type: "ok", variant: index };
  }
}

/** A pushed `MetadataEvent` on a session channel: only title, directory and process matter here. */
export type TerminalEvent =
  | { type: "title"; title: string }
  | { type: "directory"; directory: string }
  | { type: "process"; process: Process }
  | { type: "history"; total: number };

export function parseTerminalEvent(fields: Cbor[]): TerminalEvent | null {
  const { index, fields: f } = variant(fields[0] as Cbor, "metadata event");
  if (index === 0) return { type: "title", title: str(f[0] as Cbor, "title") };
  if (index === 1) return { type: "directory", directory: pathText(f[0] as Cbor, "directory") };
  if (index === 2) {
    return {
      type: "process",
      process: { name: str(f[0] as Cbor, "process"), isShell: flag(f[1], "is_shell") },
    };
  }
  if (index === 4) return { type: "history", total: Number(u64(f[0] as Cbor, "history total")) };
  return null;
}

/** A pushed screen frame: changed rows only, unless `reset` (resize, clear), which repaints. */
export interface ScreenFrame {
  size: { cols: number; rows: number };
  seq: U64;
  reset: boolean;
  rows: MuxyRow[];
}

export function parseScreenFrame(fields: Cbor[]): ScreenFrame {
  const f = arr(fields[0] as Cbor, "frame");
  return {
    size: size(f[0] as Cbor),
    seq: u64(f[2] as Cbor, "frame seq"),
    reset: flag(f[3], "frame reset"),
    rows: decodeRows(f[4] as Cbor, "frame rows"),
  };
}

/**
 * The generation half of a history cursor. A cursor is `generation tag | row
 * index`; the tag changes whenever scrollback stops being append-only
 * (clear, resize, trimmed top, screen switch), so equal tags mean the rows
 * already read are still the oldest rows.
 */
export function cursorGeneration(cursor: U64): bigint {
  return BigInt(cursor) & ~0xffffffffn;
}
