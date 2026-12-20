/**
 * Tests for the eBay OAuth start handler (Sentry DEALDEX-1).
 *
 * The defect: POST /api/settings/ebay/oauth/start delegated session
 * handling to the server function's auth middleware, whose thrown
 * UnauthorizedError escaped the file route uncaught and surfaced as a
 * bare HTTP 500 for every session-less (native) call.  The plain
 * handler must answer every expected failure with its real status —
 * 401 without a session, 503 without server config — and never throw.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { consumeOAuthState, handleEbayOAuthStart, peekOAuthStateUserId } from "./ebay-oauth";

const CONFIGURED: Record<string, string | undefined> = {
  EBAY_APP_ID: "test-app-id",
  EBAY_CERT_ID: "test-cert-id",
  EBAY_REDIRECT_URI: "https://dealdex.net/api/settings/ebay/oauth/callback",
  EBAY_ENV: "production",
};

describe("handleEbayOAuthStart", () => {
  it("returns 401, and does not throw, when there is no session user", async () => {
    const res = await handleEbayOAuthStart(null, CONFIGURED);
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error?: string };
    assert.equal(body.error, "unauthorized");
  });

  it("returns 503 when eBay OAuth is not configured on the server", async () => {
    const res = await handleEbayOAuthStart("user-1", {});
    assert.equal(res.status, 503);
  });

  it("returns a consent URL and records a consumable state for a signed-in user", async () => {
    const res = await handleEbayOAuthStart("user-1", CONFIGURED);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { url: string };
    const url = new URL(body.url);
    assert.equal(`${url.origin}${url.pathname}`, "https://auth.ebay.com/oauth2/authorize");
    assert.equal(url.searchParams.get("client_id"), "test-app-id");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("scope"), "https://api.ebay.com/oauth/api_scope");
    const state = url.searchParams.get("state");
    assert.ok(state);
    // The callback route can resolve the owner from the state when the
    // eBay redirect carries no session (native flow), without consuming it.
    assert.equal(peekOAuthStateUserId(state), "user-1");
    const payload = consumeOAuthState(state);
    assert.equal(payload?.userId, "user-1");
    assert.equal(peekOAuthStateUserId(state), null);
  });
});
