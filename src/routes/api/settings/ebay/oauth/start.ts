/**
 * POST /api/settings/ebay/oauth/start — begin the eBay OAuth Authorization
 * Code + PKCE flow.  Returns a URL the client should open in a system
 * browser (or web view on native); the redirect-back lands on
 * /api/settings/ebay/oauth/callback.
 *
 * Session resolution happens HERE, in the route, not inside the server
 * function: native clients (iOS/Android) carry their session as an
 * `Authorization: Bearer …` token and have no Better Auth cookie for the
 * auth middleware to read, and the middleware's thrown UnauthorizedError
 * used to escape this handler uncaught, surfacing as a bare HTTP 500 for
 * every native "Connect eBay" tap (Sentry DEALDEX-1).  Resolving the user
 * with `requireUserId(bearer)` accepts both the cookie session (web) and
 * the native bearer token, and every failure mode is mapped to its real
 * status below — 401 for a missing session, never a masked 500.
 */
import { createFileRoute } from "@tanstack/react-router";
import { handleEbayOAuthStart } from "@/lib/server/ebay-oauth";
import { requireUserId } from "@/lib/auth/verify.server";

function bearer(request: Request): string | undefined {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m?.[1]?.trim();
}

export const Route = createFileRoute("/api/settings/ebay/oauth/start")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let userId: string;
        try {
          userId = await requireUserId(bearer(request));
        } catch (err) {
          const status = (err as { status?: unknown })?.status;
          if (typeof status === "number" && status >= 400 && status < 500) {
            return Response.json(
              { error: status === 401 ? "unauthorized" : "request rejected" },
              { status },
            );
          }
          // A throw without a client status is a server misconfiguration
          // (e.g. auth disabled against a real database).  Log it and say so
          // honestly instead of letting it escape as an opaque 500.
          console.error(
            "[ebay-oauth/start] session resolution failed:",
            err instanceof Error ? err.name : "unknown error",
          );
          return Response.json(
            { error: "eBay OAuth start failed: server auth is misconfigured." },
            { status: 500 },
          );
        }
        return handleEbayOAuthStart(userId);
      },
    },
  },
});
