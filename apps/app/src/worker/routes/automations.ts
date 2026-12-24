import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, eq } from "drizzle-orm";
import type { Env } from "../lib/env";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { requireSignedIn } from "../lib/signedIn";
import { parseOr400 } from "../lib/validate";
import * as automations from "../services/automations";

// Automations (ATUR-12), see services/automations.ts.
//
// /api/me/automations: the caller's own automations. Anything that makes code
// run on a machine (create, change, enable, run now) needs a signed-in
// session; an API key may list them, read runs, switch them off or delete them.
// A webhook's secret is shown only by create and rotate-secret.
export const automationRoutes = new Hono<{ Bindings: Env }>({ strict: false });

async function json(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new HTTPException(400, { message: "JSON body required" });
  }
}

automationRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  return c.json({
    automations: await automations.list(db, c.get("user").sub),
    features: automations.FEATURES,
  });
});

automationRoutes.post("/", async (c) => {
  requireSignedIn(c, "create automations");
  const input = parseOr400(automations.createSchema, await json(c));
  const created = await automations.create(getDb(c.env.DB), c.get("user").sub, input);
  return c.json(created, 201);
});

automationRoutes.get("/:id", async (c) => {
  const db = getDb(c.env.DB);
  return c.json({
    automation: await automations.get(db, c.get("user").sub, c.req.param("id")),
  });
});

automationRoutes.patch("/:id", async (c) => {
  const input = parseOr400(automations.updateSchema, await json(c));
  if (!automations.onlyDisables(input)) requireSignedIn(c, "change automations");
  const db = getDb(c.env.DB);
  const automation = await automations.update(db, c.get("user").sub, c.req.param("id"), input);
  return c.json({ automation });
});

automationRoutes.delete("/:id", async (c) => {
  await automations.remove(getDb(c.env.DB), c.get("user").sub, c.req.param("id"));
  return c.json({ ok: true });
});

automationRoutes.post("/:id/rotate-secret", async (c) => {
  requireSignedIn(c, "change automations");
  const secret = await automations.rotateSecret(
    getDb(c.env.DB),
    c.get("user").sub,
    c.req.param("id"),
  );
  return c.json({ secret });
});

automationRoutes.get("/:id/runs", async (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  const runs = await automations.listRuns(
    getDb(c.env.DB),
    c.get("user").sub,
    c.req.param("id"),
    Number.isFinite(limit) ? limit : 50,
  );
  return c.json({ runs });
});

// Runs it now with its own prompt (issue triggers need an issue, so not those).
automationRoutes.post("/:id/run", async (c) => {
  requireSignedIn(c, "run automations");
  const db = getDb(c.env.DB);
  const row = await automations.findOwned(db, c.get("user").sub, c.req.param("id"));
  if (row.trigger === "issue") {
    throw new HTTPException(400, {
      message: "issue automations run when an issue arrives",
    });
  }
  const outcome = await automations.run(c.env, db, row, { source: "manual" });
  return c.json(outcome);
});

// Public webhook receiver: POST /api/hooks/automations/:id, mounted before the
// session gate. The HMAC signature is the credential; nothing is written
// before it checks out. The run continues after the reply (senders such as
// GitHub give up after 10 s), so the answer is 202 with the run's id.
export const automationHookRoutes = new Hono<{ Bindings: Env }>({
  strict: false,
});

automationHookRoutes.post("/:id", async (c) => {
  const id = c.req.param("id");
  const db = getDb(c.env.DB);
  const [row] = await db
    .select()
    .from(schema.automations)
    .where(and(eq(schema.automations.id, id), eq(schema.automations.trigger, "webhook")))
    .limit(1);
  if (!row?.secret) return c.json({ error: "not found" }, 404);
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > automations.MAX_WEBHOOK_BODY) return c.json({ error: "body too large" }, 413);
  const body = await readCapped(c.req.raw.body, automations.MAX_WEBHOOK_BODY);
  if (!body) return c.json({ error: "body too large" }, 413);
  const signature = c.req.header("x-hub-signature-256") ?? c.req.header("x-atur-signature-256");
  if (!(await automations.validSignature(row.secret, body, signature))) {
    return c.json({ error: "invalid signature" }, 401);
  }
  if (row.enabled !== 1) return c.json({ ok: true, status: "disabled" }, 202);
  const event = c.req.header("x-github-event") ?? null;
  // GitHub's hello on hook creation: answered, never run.
  if (event === "ping") return c.json({ ok: true, status: "pong" });
  const text = new TextDecoder().decode(body);
  let payload: unknown = text;
  const type = c.req.header("content-type") ?? "";
  if (type.includes("application/x-www-form-urlencoded")) {
    // GitHub's form encoding puts the JSON in `payload`.
    const form = new URLSearchParams(text).get("payload");
    if (form !== null) payload = parseOr(form);
  } else if (text.trim() !== "") {
    payload = parseOr(text);
  }
  const config = automations.webhookConfigOf(row);
  // The body is what the signature covers, so it names the delivery: a
  // redelivery, or a signed body replayed with other headers, runs once. A
  // payload field (dedupe_path) can name it instead.
  const fromPayload = config.dedupe_path ? automations.valueAt(payload, config.dedupe_path) : null;
  const dedupeKey = fromPayload
    ? `key:${fromPayload.slice(0, 200)}`
    : `body:${await automations.sha256Hex(body)}`;
  if (await automations.seen(db, row.id, dedupeKey)) {
    return c.json({ ok: true, status: "duplicate" }, 202);
  }
  const reason = automations.filterReason(config, event, payload);
  if (reason) {
    const outcome = await automations.recordSkipped(
      db,
      row.id,
      "webhook",
      "filtered",
      reason,
      dedupeKey,
    );
    return c.json({ ok: true, status: outcome.duplicate ? "duplicate" : "filtered" }, 202);
  }
  const prompt = automations.webhookPrompt(row.prompt, event, payload);
  const running = automations.run(c.env, db, row, {
    source: "webhook",
    dedupeKey,
    prompt,
  });
  c.executionCtx.waitUntil(
    running.catch((err: unknown) => {
      console.error(`automation ${row.id} webhook run failed:`, err);
    }),
  );
  return c.json({ ok: true, status: "accepted" }, 202);
});

/** The whole body, or null once it passes `max` bytes (chunked bodies have no length). */
async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function parseOr(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
