import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import * as schema from "../../db/schema";
import type { Env } from "../../lib/env";
import {
  APPLE_APP,
  verifyAppleNotificationJws,
  verifyAppleTransactionJws,
} from "../../lib/store/apple";
import type { GooglePlayClient, GoogleSubscription } from "../../lib/store/google";
import { errorMiddleware } from "../../middleware/error";
import { deleteAccount } from "../../services/account";
import { billingFor } from "../../services/billing";
import {
  applyAppleNotification,
  applyAppleTransaction,
  applyPlayPurchase,
} from "../../services/storeBilling";
import { createTestAppleChain, type TestAppleChain } from "../../test/appleChain";
import { createTestDb, sqliteSupported, type TestDb } from "../../test/sqliteD1";
import { appStoreWebhookRoutes, storeRoutes } from "../store";

const DAY = 86_400_000;
const env = { ATUR_BILLING_WEBHOOK_SECRET: "x" } as Env;

describe.skipIf(!sqliteSupported)("plans bought in the app", () => {
  let t: TestDb;
  let chain: TestAppleChain;
  const billing = (id: string) => billingFor(t.db, env, { id, email: `${id}@example.com` });

  beforeEach(async () => {
    t = await createTestDb();
    chain = await createTestAppleChain();
    await t.db
      .insert(schema.users)
      .values(["u1", "u2"].map((id) => ({ id, email: `${id}@example.com`, username: id })));
  });

  describe("App Store", () => {
    const payload = (over: Record<string, unknown> = {}) => ({
      transactionId: "t1",
      originalTransactionId: "o1",
      bundleId: APPLE_APP.bundleId,
      productId: "com.diatur.app.solo.monthly",
      environment: "Production",
      signedDate: Date.now(),
      expiresDate: Date.now() + 30 * DAY,
      ...over,
    });
    const options = () => ({ rootSha256: chain.rootSha256, apps: [APPLE_APP] });
    const buy = async (userId: string, over: Record<string, unknown> = {}) => {
      const r = await verifyAppleTransactionJws(await chain.sign(payload(over)), options());
      if (!r.ok) return r.reason;
      return applyAppleTransaction(t.db, userId, r.transaction);
    };
    const notify = async (over: Record<string, unknown>, signedDate: number) => {
      const r = await verifyAppleNotificationJws(
        await chain.sign({
          notificationType: "DID_RENEW",
          signedDate,
          data: {
            bundleId: APPLE_APP.bundleId,
            appAppleId: APPLE_APP.appAppleId,
            environment: "Production",
            signedTransactionInfo: await chain.sign(payload(over)),
          },
        }),
        options(),
      );
      if (!r.ok) return r.reason;
      return applyAppleNotification(t.db, r.notification);
    };

    it("a verified purchase entitles the buyer only", async () => {
      expect(await buy("u1")).toBe("applied");
      expect(await billing("u1")).toMatchObject({
        entitled: true,
        plan: "solo",
        status: "active",
        source: "apple",
      });
      expect((await billing("u2")).entitled).toBe(false);
    });

    it("refuses another app, an unknown product and another account's subscription", async () => {
      expect(await buy("u1", { bundleId: "com.other" })).toBe("bundle");
      expect(await buy("u1", { productId: "x" })).toBe("product");
      await buy("u1");
      expect(await buy("u2")).toBe("other-account");
      expect((await billing("u2")).entitled).toBe(false);
    });

    it("renews, upgrades, ignores older statements, and ends on refund", async () => {
      const now = Date.now();
      await buy("u1", { signedDate: now - 5000, expiresDate: now - 1000 });
      expect(await billing("u1")).toMatchObject({ entitled: false, status: "expired" });
      const team = {
        transactionId: "t2",
        productId: "com.diatur.app.team.monthly",
        expiresDate: now + 30 * DAY,
      };
      expect(await notify(team, now)).toBe("applied");
      expect(await billing("u1")).toMatchObject({ entitled: true, plan: "team" });
      await buy("u1", { signedDate: now - 9000, expiresDate: now - 1000 });
      expect((await billing("u1")).entitled).toBe(true);
      // The first period refunded: the current one stands. Then the current one.
      expect(await notify({ revocationDate: now }, now + 1000)).toBe("ignored");
      expect(await notify({ ...team, revocationDate: now - 1 }, now + 2000)).toBe("applied");
      expect((await billing("u1")).entitled).toBe(false);
    });

    it("a store Team plan covers the owner's workspace members", async () => {
      await t.db
        .insert(schema.workspaces)
        .values({ id: "w1", name: "W", slug: "w", ownerId: "u1" });
      await t.db
        .insert(schema.workspaceMembers)
        .values({ id: "m1", workspaceId: "w1", memberId: "u2" });
      await buy("u1");
      expect((await billing("u2")).entitled).toBe(false);
      await buy("u1", { productId: "com.diatur.app.team.monthly", signedDate: Date.now() + 1 });
      expect((await billing("u2")).entitled).toBe(true);
    });

    it("deleting the account frees the subscription for the next one", async () => {
      await buy("u1");
      await deleteAccount(t.db, "u1");
      expect(await buy("u2")).toBe("applied");
    });

    it("the public routes accept only Apple's own signature", async () => {
      const app = new Hono<{ Bindings: Env }>();
      app.use("*", errorMiddleware);
      app.use("/me/*", async (c, next) => {
        c.set("user", { sub: "u1", email: "x" } as never);
        await next();
      });
      app.route("/webhooks", appStoreWebhookRoutes);
      app.route("/me/store", storeRoutes);
      const post = async (path: string, body: unknown) =>
        (
          await app.request(path, { method: "POST", body: JSON.stringify(body) }, {
            ...env,
            DB: t.d1,
          } as never)
        ).status;
      const forged = await chain.sign(payload());
      expect(await post("/webhooks", { signedPayload: forged })).toBe(403);
      expect(await post("/webhooks", {})).toBe(400);
      expect(await post("/me/store/apple", { signed_transaction: forged })).toBe(400);
      expect(await post("/me/store/google", { purchase_token: "x" })).toBe(503);
      expect(await t.db.select().from(schema.storeSubscriptions)).toHaveLength(0);
    });
  });

  describe("Google Play", () => {
    const sub = (over: Partial<GoogleSubscription> = {}): GoogleSubscription => ({
      state: "active",
      acknowledged: false,
      productId: "team",
      basePlanId: "monthly",
      expiresAt: new Date(Date.now() + 30 * DAY),
      orderId: "GPA.1",
      ...over,
    });
    const client = (s: GoogleSubscription | null) => ({
      getSubscription: vi.fn<GooglePlayClient["getSubscription"]>(async () => s),
      acknowledge: vi.fn<GooglePlayClient["acknowledge"]>(async () => {}),
    });

    it("entitles and acknowledges a paid purchase once", async () => {
      const c = client(sub());
      expect(await applyPlayPurchase(t.db, c, "u1", "tok")).toBe("applied");
      expect(c.acknowledge).toHaveBeenCalledWith("team", "tok");
      expect(await billing("u1")).toMatchObject({
        entitled: true,
        plan: "team",
        source: "google",
      });
      const again = client(sub({ acknowledged: true }));
      await applyPlayPurchase(t.db, again, "u1", "tok");
      expect(again.acknowledge).not.toHaveBeenCalled();
    });

    it("grants nothing for pending, unknown or foreign purchases", async () => {
      expect(await applyPlayPurchase(t.db, client(sub({ state: "pending" })), "u1", "a")).toBe(
        "pending",
      );
      expect(await applyPlayPurchase(t.db, client(null), "u1", "b")).toBe("invalid");
      expect(await applyPlayPurchase(t.db, client(sub({ productId: "x" })), "u1", "c")).toBe(
        "invalid",
      );
      const c = client(sub());
      await applyPlayPurchase(t.db, client(sub()), "u1", "tok");
      expect(await applyPlayPurchase(t.db, c, "u2", "tok")).toBe("other-account");
      expect(c.acknowledge).not.toHaveBeenCalled();
      expect((await billing("u2")).entitled).toBe(false);
    });

    it("ends access when Google says the plan ended or payment is on hold", async () => {
      for (const state of ["expired", "hold", "paused"] as const) {
        await applyPlayPurchase(t.db, client(sub()), "u1", state);
        await t.db
          .update(schema.storeSubscriptions)
          .set({ signedAt: "2020" })
          .where(eq(schema.storeSubscriptions.id, `google:${state}`));
        await applyPlayPurchase(t.db, client(sub({ state })), "u1", state);
      }
      expect((await billing("u1")).entitled).toBe(false);
    });
  });
});
