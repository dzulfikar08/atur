import { Hono } from "hono";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { getDb } from "../db/index";
import type { Env } from "../lib/env";
import {
  APPLE_APP,
  APPLE_ROOT_CA_G3_SHA256,
  verifyAppleNotificationJws,
  verifyAppleTransactionJws,
} from "../lib/store/apple";
import { parseOr400 } from "../lib/validate";
import * as store from "../services/storeBilling";

const appleOptions = { rootSha256: APPLE_ROOT_CA_G3_SHA256, apps: [APPLE_APP] };

// Plans bought in the app, mounted at /api/me/store behind the session gate. The app sends the
// store's own proof after a purchase, on "Restore purchases" and on launch.
export const storeRoutes = new Hono<{ Bindings: Env }>({ strict: false });

const appleSchema = z.object({ signed_transaction: z.string().min(1).max(20_000) });
const googleSchema = z.object({ purchase_token: z.string().min(1).max(4_000) });

function answer(c: Context, result: store.StoreResult) {
  if (result === "applied" || result === "pending") return c.json({ status: result });
  if (result === "other-account") {
    return c.json({ error: "This subscription belongs to another Atur account." }, 409);
  }
  return c.json({ error: "The store did not confirm this purchase." }, 400);
}

storeRoutes.post("/apple", async (c) => {
  const body = parseOr400(appleSchema, await c.req.json().catch(() => null));
  const checked = await verifyAppleTransactionJws(body.signed_transaction, appleOptions);
  if (!checked.ok) {
    console.error(`app store purchase rejected: ${checked.reason}`);
    return answer(c, "invalid");
  }
  return answer(
    c,
    await store.applyAppleTransaction(getDb(c.env.DB), c.get("user").sub, checked.transaction),
  );
});

storeRoutes.post("/google", async (c) => {
  const body = parseOr400(googleSchema, await c.req.json().catch(() => null));
  const client = store.playClient(c.env);
  if (!client) throw new HTTPException(503, { message: "Google Play billing is not configured" });
  return answer(
    c,
    await store.applyPlayPurchase(getDb(c.env.DB), client, c.get("user").sub, body.purchase_token),
  );
});

// App Store Server Notifications V2, mounted at /webhooks/app-store outside the session gate: the
// Apple signature is the credential. A failure answers 5xx, so Apple sends it again.
export const appStoreWebhookRoutes = new Hono<{ Bindings: Env }>({ strict: false }).post(
  "/",
  async (c) => {
    const body = (await c.req.json().catch(() => null)) as { signedPayload?: unknown } | null;
    if (typeof body?.signedPayload !== "string") {
      throw new HTTPException(400, { message: "signedPayload is required" });
    }
    const checked = await verifyAppleNotificationJws(body.signedPayload, appleOptions);
    if (!checked.ok) {
      console.error(`app store notification rejected: ${checked.reason}`);
      throw new HTTPException(403, { message: "Invalid signature" });
    }
    const result = await store.applyAppleNotification(getDb(c.env.DB), checked.notification);
    return c.json({ ok: true, result });
  },
);
