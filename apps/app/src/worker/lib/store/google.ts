// Google Play Billing, server side: service-account auth and the Android Publisher API calls we
// need (purchases.subscriptionsv2.get and the acknowledge call). WebCrypto + fetch only, so it
// runs on Workers. Play Console sells two subscriptions, `solo` and `team`, each with the base
// plan `monthly`.

export const PLAY_PACKAGE_NAME = "com.diatur.app";
export const PLAY_PRODUCT_IDS: readonly string[] = ["solo", "team"];

const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const PUBLISHER_BASE = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";

export interface GooglePlayEnv {
  /** Service account key JSON (Play Console API access). Unset = Play billing off. */
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?: string;
}

export interface GooglePlayConfig {
  clientEmail: string;
  privateKeyPem: string;
  tokenUri: string;
}

/** null when the service account is unset or unusable: Play billing reports unavailable. */
export function googlePlayConfig(env: GooglePlayEnv): GooglePlayConfig | null {
  const raw = env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const account = json as { client_email?: unknown; private_key?: unknown; token_uri?: unknown };
  if (typeof account?.client_email !== "string" || !account.client_email) return null;
  if (typeof account.private_key !== "string" || !account.private_key) return null;
  const tokenUri = typeof account.token_uri === "string" ? account.token_uri : DEFAULT_TOKEN_URI;
  if (!tokenUri.startsWith("https://")) return null;
  return {
    clientEmail: account.client_email,
    privateKeyPem: account.private_key,
    tokenUri,
  };
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  // Secrets are sometimes stored with literal "\n" sequences.
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

/** RS256 JWT bearer assertion for the service account's OAuth token request. */
export async function buildServiceAccountAssertion(
  config: Pick<GooglePlayConfig, "clientEmail" | "privateKeyPem" | "tokenUri">,
  nowMs: number,
): Promise<string> {
  const enc = new TextEncoder();
  const iat = Math.floor(nowMs / 1000);
  const claims = {
    iss: config.clientEmail,
    scope: PUBLISHER_SCOPE,
    aud: config.tokenUri,
    iat,
    exp: iat + 3600,
  };
  const signingInput = `${b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))}.${b64url(
    enc.encode(JSON.stringify(claims)),
  )}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(config.privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(signingInput)),
  );
  return `${signingInput}.${b64url(signature)}`;
}

export type GoogleSubscriptionState =
  | "pending"
  | "active"
  | "canceled"
  | "grace"
  | "hold"
  | "paused"
  | "expired"
  | "pending_canceled"
  | "unspecified";

const STATE_BY_API: Record<string, GoogleSubscriptionState> = {
  SUBSCRIPTION_STATE_PENDING: "pending",
  SUBSCRIPTION_STATE_ACTIVE: "active",
  SUBSCRIPTION_STATE_CANCELED: "canceled",
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: "grace",
  SUBSCRIPTION_STATE_ON_HOLD: "hold",
  SUBSCRIPTION_STATE_PAUSED: "paused",
  SUBSCRIPTION_STATE_EXPIRED: "expired",
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: "pending_canceled",
};

/** Fields of SubscriptionPurchaseV2 that the entitlement decision reads, normalized. */
export interface GoogleSubscription {
  state: GoogleSubscriptionState;
  /** Play refunds a purchase that is not acknowledged within 3 days. */
  acknowledged: boolean;
  productId: string;
  basePlanId: string | null;
  expiresAt: Date | null;
  /** Latest order that was actually charged (renewals get a `..N` suffix). */
  orderId: string | null;
}

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const optString = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

function parseSubscription(json: unknown): GoogleSubscription | null {
  if (!isObject(json)) return null;
  const lineItems = Array.isArray(json.lineItems) ? json.lineItems.filter(isObject) : [];
  // A plan change can list the old and the new product: the one that runs longest counts.
  const ends = (line: JsonObject) => Date.parse(optString(line.expiryTime) ?? "") || 0;
  const item = lineItems.sort((a, b) => ends(b) - ends(a))[0];
  const productId = optString(item?.productId);
  if (!item || !productId) return null;

  const offer = isObject(item.offerDetails) ? item.offerDetails : {};
  const expiryText = optString(item.expiryTime);
  const expiry = expiryText ? new Date(expiryText) : null;
  return {
    state: STATE_BY_API[optString(json.subscriptionState) ?? ""] ?? "unspecified",
    acknowledged: json.acknowledgementState !== "ACKNOWLEDGEMENT_STATE_PENDING",
    productId,
    basePlanId: optString(offer.basePlanId),
    expiresAt: expiry && Number.isFinite(expiry.getTime()) ? expiry : null,
    orderId: optString(item.latestSuccessfulOrderId) ?? optString(json.latestOrderId),
  };
}

/** The two Android Publisher calls the flow needs. Tests substitute the HTTP layer underneath. */
export interface GooglePlayClient {
  /** null = Play does not know this token (bad, foreign-app, or long-expired). Throws on outages. */
  getSubscription(purchaseToken: string): Promise<GoogleSubscription | null>;
  acknowledge(productId: string, purchaseToken: string): Promise<void>;
}

/**
 * Android Publisher client for one service account. Keeps the OAuth access token in memory until a
 * minute before it expires.
 */
export function createGooglePlayClient(
  config: Pick<GooglePlayConfig, "clientEmail" | "privateKeyPem" | "tokenUri">,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): GooglePlayClient {
  let cached: { token: string; expiresAt: number } | null = null;

  const accessToken = async (): Promise<string> => {
    if (cached && cached.expiresAt > now() + 60_000) return cached.token;
    const assertion = await buildServiceAccountAssertion(config, now());
    const res = await fetchImpl(config.tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    const body = (await res.json().catch(() => null)) as {
      access_token?: string;
      expires_in?: number;
    } | null;
    if (!res.ok || !body?.access_token) {
      throw new Error(`google oauth ${res.status}`);
    }
    cached = { token: body.access_token, expiresAt: now() + (body.expires_in ?? 3600) * 1000 };
    return cached.token;
  };

  const call = async (path: string, init: RequestInit = {}): Promise<Response> =>
    fetchImpl(`${PUBLISHER_BASE}/${PLAY_PACKAGE_NAME}/${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${await accessToken()}` },
    });

  return {
    async getSubscription(purchaseToken) {
      const res = await call(
        `purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`,
      );
      // 400 = malformed or other-app token, 404 = unknown, 410 = purchase gone.
      if (res.status === 400 || res.status === 404 || res.status === 410) return null;
      if (!res.ok) throw new Error(`google subscriptionsv2.get ${res.status}`);
      return parseSubscription(await res.json().catch(() => null));
    },
    async acknowledge(productId, purchaseToken) {
      const res = await call(
        `purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      if (!res.ok) throw new Error(`google subscriptions.acknowledge ${res.status}`);
    },
  };
}
