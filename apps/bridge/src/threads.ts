/**
 * Agent thread routes (ATUR-9 thread contract): pure `Request -> Response`
 * over a PaneBackend, like manage.ts, plus the `/thread` WebSocket stream.
 * server.ts dispatches here after the x-bridge-token check.
 *
 *   GET  /threads                         -> {supported, threads, projects, agents}
 *   POST /threads  {project?,agent,model?,access,prompt,link?} -> 201 {thread}
 *   POST /threads/worktree {project,agent,model?,access,prompt,link?,
 *        worktree:{base_ref?,from_origin?,name?}} -> 201 {thread, worktree}
 *        (a new Git worktree each time; never the project's own folder)
 *   GET  /threads/:id/history?before&max  -> {records, moreBefore}  (no before: the newest)
 *   POST /threads/:id/prompt {text, steer?} -> {ok:true}  (steer: into the running turn)
 *   POST /threads/:id/interrupt           -> {ok:true}
 *   POST /threads/:id/answer {approval,decision} -> {ok:true}
 *   POST /threads/:id/link {link: {label,title,url} | null} -> {ok:true}
 *   POST /threads/:id/question {question, answers: [{selected, text?}] | null} -> {ok:true}
 *   POST /threads/:id/queue {id, action: "remove"|"sendNow"} -> {ok:true}
 *   POST /threads/:id/resume              -> {ok:true}  (held threads go on)
 *   POST /threads/:id/rewind {prompt, restore_files?, text?} -> {ok:true}
 *   POST /threads/:id/settings {model?, effort?, fast?, access?, plan?} -> {ok:true}
 *        (merged over the thread's current settings)
 *   WS   /thread?session=<id>[&after=<seq>]
 *
 * 400 invalid input, 404 unknown thread, 501 no agent threads on this machine
 * (or an Atur Terminal too old for the request), 502 terminal server failure;
 * every error is `{error}` with the server's message.
 */
import {
  InputError,
  PaneGoneError,
  ThreadsUnsupportedError,
  type PaneBackend,
  type QuestionAnswer,
  type StartThreadOptions,
  type ThreadBackend,
  type ThreadSubscription,
} from "./backend";
import {
  ACCESS_NUMBERS,
  DECISION_NUMBERS,
  IMAGE_HASH,
  PROVIDER_BY_AGENT,
  type AccessName,
  type DecisionName,
  type SettingsJson,
  type ThreadLinkJson,
  type ThreadListJson,
} from "./thread-json";
import { parseWorktreeRequest } from "./worktree-git";

/** A prompt may be 1 MiB; JSON escaping can grow it. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_HISTORY = 512;
const DEFAULT_HISTORY = 100;
export const THREAD_ID = /^[1-9][0-9]{0,19}$/;
const SEQ = /^[0-9]{1,16}$/;
const UNSUPPORTED: ThreadListJson = { supported: false, threads: [], projects: [], agents: [] };

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new InputError("body too large");
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new InputError("body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new InputError("body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value === "") throw new InputError(`${key} is required`);
  return value;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new InputError(`${key} must be a string`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: Record<T, number>, key: string): T {
  if (typeof value === "string" && Object.hasOwn(allowed, value)) return value as T;
  throw new InputError(`${key} must be one of ${Object.keys(allowed).join(", ")}`);
}

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

/** The longest link fields Atur Terminal accepts (`ThreadLink::validate`), in UTF-8 bytes. */
export const MAX_LINK_LABEL = 64;
export const MAX_LINK_TITLE = 512;
export const MAX_LINK_URL = 2048;

/** A `{label, title, url}` link as Atur Terminal accepts it; null for null. */
export function parseLink(value: unknown): ThreadLinkJson | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new InputError("link must be {label, title, url} or null");
  }
  const { label, title, url } = value as Record<string, unknown>;
  if (typeof label !== "string" || label === "" || utf8Length(label) > MAX_LINK_LABEL) {
    throw new InputError(`link.label must be 1 to ${MAX_LINK_LABEL} bytes`);
  }
  if (typeof title !== "string" || utf8Length(title) > MAX_LINK_TITLE) {
    throw new InputError(`link.title must be a string of at most ${MAX_LINK_TITLE} bytes`);
  }
  if (typeof url !== "string" || !url.startsWith("https://") || utf8Length(url) > MAX_LINK_URL) {
    throw new InputError(`link.url must be an https:// URL of at most ${MAX_LINK_URL} bytes`);
  }
  return { label, title, url };
}

/** Atur Terminal's limits on questions (`validate_answers`), in UTF-8 bytes. */
export const MAX_QUESTIONS = 16;
export const MAX_QUESTION_OPTIONS = 64;
export const MAX_QUESTION_TEXT = 8 * 1024;
/** The longest model name or effort (`MAX_AGENT_NAME`). */
const MAX_AGENT_NAME = 1024;
/** What Atur Terminal accepts as a model or effort: it becomes a command-line argument. */
const AGENT_ARGUMENT = /^[A-Za-z0-9._:/@+[\]-]+$/;

/** `answers: [{selected: string[], text?: string}] | null` as Atur Terminal accepts them. */
export function parseAnswers(value: unknown): QuestionAnswer[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_QUESTIONS) {
    throw new InputError(`answers must be 1 to ${MAX_QUESTIONS} answers, or null to decline`);
  }
  return value.map((raw, i) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new InputError(`answers[${i}] must be {selected, text?}`);
    }
    const { selected = [], text } = raw as Record<string, unknown>;
    if (
      !Array.isArray(selected) ||
      selected.length > MAX_QUESTION_OPTIONS ||
      selected.some((l) => typeof l !== "string" || utf8Length(l) > MAX_QUESTION_TEXT)
    ) {
      throw new InputError(
        `answers[${i}].selected must be at most ${MAX_QUESTION_OPTIONS} option labels`,
      );
    }
    if (text !== undefined && text !== null && typeof text !== "string") {
      throw new InputError(`answers[${i}].text must be a string`);
    }
    const typed = typeof text === "string" && text.trim() !== "" ? text : null;
    if (typed !== null && utf8Length(typed) > MAX_QUESTION_TEXT) {
      throw new InputError(`answers[${i}].text is too long`);
    }
    if (selected.length === 0 && typed === null) {
      throw new InputError(`answers[${i}] needs a chosen option or a text`);
    }
    return { selected: selected as string[], text: typed };
  });
}

function agentArgument(value: unknown, key: string): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value === "" ||
    value.startsWith("-") ||
    value.length > MAX_AGENT_NAME ||
    !AGENT_ARGUMENT.test(value)
  ) {
    throw new InputError(`${key} must be a model or effort name, or null for the default`);
  }
  return value;
}

/** `{model?, effort?, fast?, access?, plan?}`: only the keys given change. */
export function parseSettings(body: Record<string, unknown>): Partial<SettingsJson> {
  const change: Partial<SettingsJson> = {};
  if (body.model !== undefined) change.model = agentArgument(body.model, "model");
  if (body.effort !== undefined) change.effort = agentArgument(body.effort, "effort");
  for (const key of ["fast", "plan"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "boolean") throw new InputError(`${key} must be true or false`);
    change[key] = body[key];
  }
  if (body.access !== undefined)
    change.access = oneOf<AccessName>(body.access, ACCESS_NUMBERS, "access");
  if (Object.keys(change).length === 0) {
    throw new InputError("name at least one of model, effort, fast, access, plan");
  }
  return change;
}

function optionalFlag(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new InputError(`${key} must be true or false`);
  return value;
}

function startOptions(body: Record<string, unknown>): StartThreadOptions {
  const project = optionalString(body, "project");
  if (project !== undefined && !/^[0-9a-f]{32}$/.test(project)) {
    throw new InputError("project must be an Atur Terminal project id");
  }
  return {
    project,
    agent: oneOf(body.agent, PROVIDER_BY_AGENT, "agent"),
    model: optionalString(body, "model"),
    access: oneOf<AccessName>(body.access, ACCESS_NUMBERS, "access"),
    prompt: requiredString(body, "prompt"),
    ...(body.link === undefined || body.link === null ? {} : { link: parseLink(body.link)! }),
  };
}

function intParam(url: URL, key: string, fallback: number): number {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") return fallback;
  if (!SEQ.test(raw)) throw new InputError(`${key} must be a number`);
  return Number(raw);
}

export function threadErrorResponse(e: unknown): Response {
  if (e instanceof InputError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof PaneGoneError) {
    return Response.json({ error: e.message || "thread not found" }, { status: 404 });
  }
  if (e instanceof ThreadsUnsupportedError) {
    return Response.json({ error: e.message }, { status: 501 });
  }
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
}

const ROUTE =
  /^\/threads\/([^/]+)\/(history|prompt|interrupt|answer|link|question|queue|resume|rewind|settings)$/;
const IMAGE_ROUTE = /^\/threads\/([^/]+)\/images\/([^/]+)$/;

/** The matching thread route's response, or null when the request is not one of them. */
export async function handleThreads(
  req: Request,
  url: URL,
  backend: PaneBackend,
): Promise<Response | null> {
  const { pathname } = url;
  const threads = backend.threads;
  try {
    if (pathname === "/threads" && req.method === "GET") {
      return Response.json(threads ? await threads.listThreads() : UNSUPPORTED);
    }
    if (pathname === "/threads" && req.method === "POST") {
      const opts = startOptions(await readJson(req));
      const thread = await need(threads).startThread(opts);
      console.log(`thread started: ${thread.id} ${thread.agent} in ${thread.directory}`);
      return Response.json({ thread }, { status: 201 });
    }
    if (pathname === "/threads/worktree" && req.method === "POST") {
      const body = await readJson(req);
      const opts = startOptions(body);
      if (opts.project === undefined) {
        throw new InputError("project is required: a worktree is made of a Git project, not Home");
      }
      const worktree = parseWorktreeRequest(body.worktree);
      const backendThreads = need(threads);
      if (!backendThreads.startThreadInWorktree) {
        throw new ThreadsUnsupportedError(
          "this terminal backend can't start threads in a worktree",
        );
      }
      const started = await backendThreads.startThreadInWorktree(
        { ...opts, project: opts.project },
        worktree,
        req.signal,
      );
      console.log(
        `thread started: ${started.thread.id} ${started.thread.agent} in worktree ${started.worktree.branch} (${started.worktree.directory})`,
      );
      return Response.json(started, { status: 201 });
    }
    const image = IMAGE_ROUTE.exec(pathname);
    if (image && req.method === "GET") {
      const [, id = "", hash = ""] = image;
      if (!THREAD_ID.test(id)) throw new PaneGoneError(`invalid thread id: ${id}`);
      if (!IMAGE_HASH.test(hash)) throw new InputError("invalid image hash");
      const thumbnail = url.searchParams.get("thumbnail") === "1";
      const bytes = await need(threads).threadImage(id, hash, thumbnail);
      return new Response(bytes, {
        headers: {
          "content-type": "image/webp",
          // Named by its content: it never changes.
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    }
    const match = ROUTE.exec(pathname);
    if (!match) return null;
    const [, id = "", action] = match;
    if (!THREAD_ID.test(id)) throw new PaneGoneError(`invalid thread id: ${id}`);
    if (action === "history" && req.method === "GET") {
      // No `before`: the newest records.
      const before = intParam(url, "before", Number.MAX_SAFE_INTEGER);
      const max = Math.min(intParam(url, "max", DEFAULT_HISTORY), MAX_HISTORY);
      if (max < 1) throw new InputError("max must be at least 1");
      return Response.json(await need(threads).threadHistory(id, before, max));
    }
    if (req.method !== "POST") return null;
    if (action === "prompt") {
      const body = await readJson(req);
      await need(threads).promptThread(
        id,
        requiredString(body, "text"),
        optionalFlag(body, "steer"),
      );
    } else if (action === "question") {
      const body = await readJson(req);
      if (!Object.hasOwn(body, "answers")) {
        throw new InputError("answers is required (null declines)");
      }
      const answers = parseAnswers(body.answers);
      await need(threads).answerQuestion(id, requiredString(body, "question"), answers);
      console.log(`thread ${id}: question ${answers === null ? "declined" : "answered"}`);
    } else if (action === "queue") {
      const body = await readJson(req);
      const prompt = body.id;
      if (typeof prompt !== "string" || !/^[0-9]{1,20}$/.test(prompt)) {
        throw new InputError("id must be a queued prompt id (a decimal string)");
      }
      if (body.action !== "remove" && body.action !== "sendNow") {
        throw new InputError("action must be one of remove, sendNow");
      }
      await need(threads).changeQueued(id, prompt, body.action);
    } else if (action === "resume") {
      await need(threads).resumeThread(id);
    } else if (action === "rewind") {
      const body = await readJson(req);
      const prompt = body.prompt;
      if (typeof prompt !== "number" || !Number.isSafeInteger(prompt) || prompt < 1) {
        throw new InputError("prompt must be the record number of one of your prompts");
      }
      const text = optionalString(body, "text") ?? null;
      if (text !== null && text.trim() === "") throw new InputError("text must not be blank");
      await need(threads).rewindThread(id, prompt, optionalFlag(body, "restore_files"), text);
      console.log(`thread ${id}: rewound to before record ${prompt}`);
    } else if (action === "settings") {
      await need(threads).configureThread(id, parseSettings(await readJson(req)));
    } else if (action === "interrupt") {
      await need(threads).interruptThread(id);
    } else if (action === "answer") {
      const body = await readJson(req);
      const decision = oneOf<DecisionName>(body.decision, DECISION_NUMBERS, "decision");
      await need(threads).answerThread(id, requiredString(body, "approval"), decision);
      console.log(`thread ${id}: approval ${decision}`);
    } else if (action === "link") {
      const body = await readJson(req);
      if (!Object.hasOwn(body, "link")) throw new InputError("link is required (null unlinks)");
      const link = parseLink(body.link);
      await need(threads).setThreadLink(id, link);
      console.log(`thread ${id}: ${link ? `linked to ${link.label}` : "unlinked"}`);
    } else {
      return null;
    }
    return Response.json({ ok: true });
  } catch (e) {
    return threadErrorResponse(e);
  }
}

function need(threads: ThreadBackend | undefined): ThreadBackend {
  if (!threads) throw new ThreadsUnsupportedError("this terminal backend has no agent threads");
  return threads;
}

// ── /thread stream ────────────────────────────────────────────────────────

export interface ThreadSocketData {
  thread: true;
  session: string;
  after: number | null;
  subscription: ThreadSubscription | null;
  gone: boolean;
  /** `opened` went out; until then a ping's pong waits, so `opened` stays the first message. */
  opened: boolean;
  pongDue: boolean;
  /** Acknowledgement held back while the socket's send buffer is over the limit. */
  pendingAck: (() => void) | null;
}

/** What the hub needs of a socket (Bun's ServerWebSocket in production). */
export interface ThreadSocket {
  data: ThreadSocketData;
  send(text: string): unknown;
  close(code?: number, reason?: string): void;
  /** Bytes queued for the client; absent = never congested. */
  getBufferedAmount?(): number;
}

/**
 * Records are acknowledged to the server (which then sends more) only while at
 * most this much waits in the socket's send buffer; past it, on `drain`.
 */
export const MAX_UNACKED_BUFFER = 1024 * 1024;

/** `/thread?session=&after=` → the socket's data, or an error message. */
export function threadSocketData(url: URL): ThreadSocketData | string {
  const session = url.searchParams.get("session") ?? "";
  if (!THREAD_ID.test(session)) return "session must be a thread id";
  const after = url.searchParams.get("after");
  if (after !== null && !SEQ.test(after)) return "after must be a record number";
  return {
    thread: true,
    session,
    after: after === null ? null : Number(after),
    subscription: null,
    gone: false,
    opened: false,
    pongDue: false,
    pendingAck: null,
  };
}

export class ThreadHub {
  constructor(private readonly backend: PaneBackend) {}

  async open(ws: ThreadSocket): Promise<void> {
    const send = (message: unknown) => {
      if (!ws.data.gone) ws.send(JSON.stringify(message));
    };
    const fail = (message: string, code: number) => {
      send({ type: "error", message });
      ws.data.gone = true;
      ws.close(code, message.slice(0, 100));
    };
    const threads = this.backend.threads;
    if (!threads) {
      fail("this terminal backend has no agent threads", 1008);
      return;
    }
    try {
      const subscription = await threads.openThread(ws.data.session, ws.data.after, {
        onOpened: (opened) => {
          send({ type: "opened", ...opened });
          ws.data.opened = true;
          if (ws.data.pongDue) send({ type: "pong" });
          ws.data.pongDue = false;
        },
        onRecords: (records, ack) => {
          send({ type: "records", records });
          if ((ws.getBufferedAmount?.() ?? 0) <= MAX_UNACKED_BUFFER) ack();
          else ws.data.pendingAck = ack;
        },
        onClosed: (reason) => {
          send({ type: "closed", reason });
          ws.data.gone = true;
          ws.close(1000, "thread closed");
        },
        // No `closed`: the thread goes on, and the client resumes it with `after`.
        onLost: (message) => fail(message, 1011),
      });
      if (ws.data.gone) subscription.close();
      else ws.data.subscription = subscription;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof PaneGoneError || e instanceof InputError) fail(message, 1008);
      else if (e instanceof ThreadsUnsupportedError) fail(message, 1008);
      else fail(message, 1011);
    }
  }

  /** Client frames: `{type:"ping"}` only; anything else is ignored. */
  message(ws: ThreadSocket, message: string | Buffer): void {
    if (typeof message !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "ping"
    ) {
      if (ws.data.opened) ws.send(JSON.stringify({ type: "pong" }));
      else ws.data.pongDue = true;
    }
  }

  /** The socket's send buffer drained: acknowledge what was held back. */
  drain(ws: ThreadSocket): void {
    const ack = ws.data.pendingAck;
    if (!ack || (ws.getBufferedAmount?.() ?? 0) > MAX_UNACKED_BUFFER) return;
    ws.data.pendingAck = null;
    ack();
  }

  close(ws: ThreadSocket): void {
    ws.data.pendingAck = null;
    ws.data.gone = true;
    ws.data.subscription?.close();
    ws.data.subscription = null;
  }
}
