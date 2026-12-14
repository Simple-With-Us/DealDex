/**
 * GET /api/settings/ebay/oauth/callback — eBay redirects the user's
 * browser here with ?code=…&state=…  We verify the state, exchange
 * the code for tokens, persist the refresh token, and redirect to
 * /settings?ebay=connected (or ?ebay=error on failure).
 *
 * The handler is a GET because eBay's authorization-code redirect is
 * always a GET; PKCE on the verifier side still proves the request
 * started here.
 *
 * Session resolution happens in the route (cookie or native bearer, via
 * `requireUserId`) for the same reason as oauth/start: the server
 * function's auth middleware throws for session-less calls, and that
 * throw used to escape uncaught as an HTTP 500 instead of landing on
 * the ?ebay=error redirect this route already returns for every other
 * failure.
 */
import { createFileRoute } from "@tanstack/react-router";
import { handleEbayOAuthCallback } from "@/lib/server/ebay-oauth";
import { requireUserId } from "@/lib/auth/verify.server";

function settingsRedirect(suffix: string): Response {
  const url = new URL(`/settings${suffix}`, "https://dealdex.net");
  return Response.redirect(url, 302);
}

function bearer(request: Request): string | undefined {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m?.[1]?.trim();
}

export const Route = createFileRoute("/api/settings/ebay/oauth/callback")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const code = url.searchParams.get("code") ?? "";
        const state = url.searchParams.get("state") ?? "";
        let userId: string;
        try {
          userId = await requireUserId(bearer(request));
        } catch {
          return settingsRedirect("?ebay=error");
        }
        const result = await handleEbayOAuthCallback({ code, state }, userId);
        const status = result.status ?? 200;
        if (status >= 400) {
          return settingsRedirect("?ebay=error");
        }
        return settingsRedirect("?ebay=connected");
      },
    },
  },
});
