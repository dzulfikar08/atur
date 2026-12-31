import type { BridgeRelay } from "../durable/bridgeRelay";

export type Env = {
  DB: D1Database;
  R2: R2Bucket;
  // Daily D1 → R2 backups (services/backup.ts). Bucket: atur-backups.
  BACKUPS: R2Bucket;
  ASSETS: Fetcher;
  RATE_LIMIT?: KVNamespace;
  // Cloudflare Email (send_email binding) delivers portal OTP. Absent in local
  // dev → the code is logged + returned in the response instead of being sent.
  SEND_EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  // Google OAuth ("Continue with Google"). Set via `wrangler secret put` in
  // prod and .dev.vars locally. Absent → /auth/google redirects the browser
  // back with error=oauth_disabled instead of starting the flow.
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // Sign in with Apple (native iOS). Identity tokens are verified against
  // Apple's public JWKS, so nothing is required: the audience defaults to the
  // bundle id com.diatur.app (override with APPLE_BUNDLE_ID). The three
  // APPLE_SIWA_* secrets (team id, Sign in with Apple key id, .p8 contents)
  // are optional: when all are set, the app's authorization code is redeemed
  // at sign-in and the grant is revoked at Apple on account deletion.
  APPLE_BUNDLE_ID?: string;
  APPLE_TEAM_ID?: string;
  APPLE_SIWA_KEY_ID?: string;
  APPLE_SIWA_PRIVATE_KEY?: string;
  // Herdr execution-plane bridge (ATUR-2): the local dev daemon on the dev box
  // (127.0.0.1:7601) or a https:// tunnel hostname in prod. Set via
  // `wrangler secret put` in prod and .dev.vars locally. Absent → /api/panes
  // and /api/panes/attach respond 502 (execution plane unreachable).
  HERDR_BRIDGE_URL?: string;
  // Optional shared secret; when set, proxied requests carry the
  // x-bridge-token header the bridge validates. Never in wrangler vars.
  HERDR_BRIDGE_TOKEN?: string;
  // Per-user relay of customer-run bridges (durable/bridgeRelay.ts). Customers
  // run atur-bridge on their own machine; it dials out to /api/bridge/connect
  // and this Durable Object muxes pane traffic. Absent (tests) → relay panes
  // are unavailable and /api/bridge/connect answers 503.
  BRIDGE_RELAY?: DurableObjectNamespace<BridgeRelay>;
  // Meta "ThreadsAPI" app (Threads app id + secret, not the Facebook app id).
  // Secrets in prod. Absent → the Threads inbox connect endpoint answers 503.
  THREADS_APP_ID?: string;
  THREADS_APP_SECRET?: string;
  // Optional Expo access token ("enhanced push security" in the Expo project
  // settings); sent as a bearer on push sends when set. Secret in prod.
  EXPO_ACCESS_TOKEN?: string;
  // Standard Webhooks secret (`whsec_...`) of the Polar endpoint that reports
  // Atur Cloud Solo/Team subscriptions (/webhooks/atur-billing). Absent → billing
  // is not managed on this server (self-host): the plan gate is off and every
  // user is entitled.
  ATUR_BILLING_WEBHOOK_SECRET?: string;
  // "1" opens paid checkout (Solo/Team). Unset → pricing pages collect emails
  // into the waitlist instead (POST /public/waitlist).
  ATUR_CHECKOUT_OPEN?: string;
  // Service account key JSON with access to the Play app: verifies plans bought
  // through Google Play (/api/me/store/google). Unset → Play purchases answer 503.
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?: string;
};
