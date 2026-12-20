/**
 * GET /api/settings — current user's settings (no secrets).
 * PUT /api/settings — patch non-secret fields (e.g. proxy_url_override) or pass
 *   `{ disconnect_ebay: true }` to revoke the stored eBay link.
 * DELETE /api/settings — disconnect the user's eBay account cleanly without
 *   clearing their proxy override or other preferences.
 *
 * Auth: accepts either the web Better Auth session cookie or a native
 * `Authorization: Bearer <token>` header via `requireUserId`.
 */
import { createFileRoute } from "@tanstack/react-router";
import { requireUserId } from "@/lib/auth/verify.server";
import { ensureDbReady } from "@/lib/db";
import { loadUserSettings, upsertUserSettings } from "@/lib/server/user-settings-store";
import { z } from "zod";

type SettingsView = {
  ebay_connected: boolean;
  ebay_username: string | null;
  ebay_oauth_expiry: string | null;
  ebay_scopes: string[];
  pushover_connected: boolean;
  email_address: string | null;
  sms_provider: string | null;
  sms_e164: string | null;
  proxy_url_override: string | null;
  updated_at: string | null;
};

function viewOf(s: Awaited<ReturnType<typeof loadUserSettings>>): SettingsView {
  if (!s) {
    return {
      ebay_connected: false,
      ebay_username: null,
      ebay_oauth_expiry: null,
      ebay_scopes: [],
      pushover_connected: false,
      email_address: null,
      sms_provider: null,
      sms_e164: null,
      proxy_url_override: null,
      updated_at: null,
    };
  }
  return {
    ebay_connected: Boolean(s.ebay_refresh_token),
    ebay_username: s.ebay_username,
    ebay_oauth_expiry: s.ebay_oauth_expiry,
    ebay_scopes: s.ebay_scopes,
    pushover_connected: Boolean(s.pushover_user_key && s.pushover_api_token),
    email_address: s.email_address,
    sms_provider: s.sms_provider,
    sms_e164: s.sms_e164,
    proxy_url_override: s.proxy_url_override,
    updated_at: s.updated_at,
  };
}


/**
 * Strict boundary schema for a settings patch.  The PUT handler parses the
 * body with this before reading any field and only uses `parsed.data`.
 */
const SettingsPatchSchema = z.strictObject({
  disconnect_ebay: z.boolean().optional(),
  proxy_url_override: z.string().nullable().optional(),
  email_address: z.string().nullable().optional(),
  sms_e164: z.string().nullable().optional(),
  sms_provider: z.string().nullable().optional(),
});

function bearer(request: Request): string | undefined {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m?.[1]?.trim();
}

async function resolveUser(request: Request): Promise<string | Response> {
  try {
    await ensureDbReady();
    return await requireUserId(bearer(request));
  } catch (err) {
    const status = (err as { status?: unknown })?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return Response.json(
        { error: status === 401 ? "unauthorized" : "request rejected" },
        { status },
      );
    }
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
}

export const Route = createFileRoute("/api/settings/")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const userId = await resolveUser(request);
        if (userId instanceof Response) return userId;
        const s = await loadUserSettings(userId);
        return Response.json(viewOf(s));
      },
      PUT: async ({ request }) => {
        const userId = await resolveUser(request);
        if (userId instanceof Response) return userId;
        const rawBody: unknown = await request.json().catch(() => null);
        const parsedBody = SettingsPatchSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          return Response.json({ error: "invalid payload" }, { status: 400 });
        }
        const body = parsedBody.data;
        // Only allow non-secret fields; refresh tokens + pushover creds are
        // vendor-set only.  `disconnect_ebay: true` clears the stored link.
        const patch: Parameters<typeof upsertUserSettings>[1] = {};
        if (body.disconnect_ebay === true) {
          patch.ebay_refresh_token = null;
          patch.ebay_oauth_expiry = null;
          patch.ebay_username = null;
          patch.ebay_scopes = [];
        }
        if (typeof body.proxy_url_override === "string") {
          patch.proxy_url_override = body.proxy_url_override.trim() || null;
        }
        if (typeof body.email_address === "string") {
          patch.email_address = body.email_address.trim() || null;
        }
        if (typeof body.sms_e164 === "string") {
          patch.sms_e164 = body.sms_e164.trim() || null;
        }
        if (typeof body.sms_provider === "string") {
          patch.sms_provider = body.sms_provider.trim() || null;
        }
        const updated = await upsertUserSettings(userId, patch);
        return Response.json(viewOf(updated));
      },
      DELETE: async ({ request }) => {
        const userId = await resolveUser(request);
        if (userId instanceof Response) return userId;
        const updated = await upsertUserSettings(userId, {
          ebay_refresh_token: null,
          ebay_oauth_expiry: null,
          ebay_username: null,
          ebay_scopes: [],
        });
        return Response.json(viewOf(updated));
      },
    },
  },
});
