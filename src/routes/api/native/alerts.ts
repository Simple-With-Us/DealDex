import { createFileRoute } from "@tanstack/react-router";
import { getSessionUser } from "@/lib/auth/verify.server";
import { ensureDbReady } from "@/lib/db";
import {
  deleteAlertRule,
  loadUserAlertRules,
  upsertAlertRule,
} from "@/lib/server/alert-rules-store";
import {
  AlertRuleSchema,
  alertRuleClientToRow,
  alertRuleRowToClient,
  normalizeAlertRule,
} from "@/lib/server/alerts";

function bearer(request: Request): string | undefined {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m?.[1]?.trim();
}

export const Route = createFileRoute("/api/native/alerts")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        await ensureDbReady();
        const user = await getSessionUser(bearer(request));
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const rows = await loadUserAlertRules(user.id);
        return Response.json({ rules: rows.map(alertRuleRowToClient) });
      },
      PUT: async ({ request }) => {
        await ensureDbReady();
        const user = await getSessionUser(bearer(request));
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        let raw: unknown;
        try {
          raw = await request.json();
        } catch {
          return Response.json({ error: "invalid payload" }, { status: 400 });
        }
        const parsed = AlertRuleSchema.safeParse(raw);
        if (!parsed.success) {
          return Response.json({ error: "invalid payload" }, { status: 400 });
        }
        const rule = normalizeAlertRule(parsed.data);
        await upsertAlertRule(alertRuleClientToRow(user.id, rule));
        return Response.json({ ok: true, rule });
      },
      DELETE: async ({ request }) => {
        await ensureDbReady();
        const user = await getSessionUser(bearer(request));
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const url = new URL(request.url);
        const id = url.searchParams.get("id")?.trim().slice(0, 80) ?? "";
        if (!id) return Response.json({ error: "missing id" }, { status: 400 });
        await deleteAlertRule(user.id, id);
        return Response.json({ ok: true });
      },
    },
  },
});
