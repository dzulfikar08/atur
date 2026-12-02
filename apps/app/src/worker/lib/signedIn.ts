import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { getCookie } from "hono/cookie";
import type { Env } from "./env";

/**
 * Refuses requests made with an API key (`pk_live_…`): routes that run code
 * on the user's computer — typing into terminals, opening them, starting or
 * prompting agent threads, answering their approvals — need a signed-in
 * session, because keys may be handed to agents and scripts.
 *
 * Reads the token the way `extractToken` in middleware/auth.ts does (Bearer,
 * then X-API-Key, then the session cookie), so it judges the token that
 * signed the request in. Kept apart from that module so route tests that mock
 * it still get the real check.
 */
export function requireSignedIn(c: Context<{ Bindings: Env }>, action: string): void {
  const bearer = c.req.header("Authorization");
  // `||`, as in extractToken: an empty X-API-Key header falls through to the cookie.
  const token = bearer?.startsWith("Bearer ")
    ? bearer.slice(7)
    : c.req.header("X-API-Key") || getCookie(c, "plane-session");
  if (token?.startsWith("pk_live_")) {
    throw new HTTPException(403, { message: `API keys can't ${action}; sign in to the app` });
  }
}
