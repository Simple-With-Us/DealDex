import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { ScanSource } from "@/lib/marketplaces/types";
import type { Verdict } from "@/lib/tcg/types";
import {
  ALERT_CHANNELS,
  DEFAULT_AUTO_BUY,
  type AlertChannel,
  type AlertHit,
  type AlertRule,
  type AutoBuyConfig,
} from "@/lib/alerts/types";
import { authMiddleware } from "@/lib/auth/middleware";
import {
  deleteAlertRule,
  loadUserAlertRules,
  upsertAlertRule,
  type AlertRuleRow,
} from "./alert-rules-store";
import { RateLimitedError, rateLimit, serverFnClientKey } from "./rate-limit";

type RemoteRule = {
  id: string;
  email: string;
  phone: string;
  pushoverUser: string;
  pushoverToken: string;
  channels: Record<AlertChannel, boolean>;
};

/**
 * Channels this build can actually deliver.
 *
 * Email and SMS have no provider wired up. They used to be offered in the UI and
 * recorded here as `ok: true` without a single request being made, so a user
 * could enable SMS alerts, see them "delivered", and never receive one. Until a
 * provider exists they are reported as unavailable and the UI disables them.
 */
export const DELIVERABLE_CHANNELS: Record<AlertChannel, boolean> = {
  native: true,
  pushover: true,
  email: false,
  sms: false,
};

export type AlertDelivery = {
  hitId: string;
  channel: AlertChannel;
  ok: boolean;
  /** Present when `ok` is false. Shown to the user rather than swallowed. */
  reason?: string;
};

const MAX_HITS = 25;
const MAX_RULES = 25;
const MAX_TEXT = 400;

function str(v: unknown, max = MAX_TEXT): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function cleanChannels(v: unknown): Record<AlertChannel, boolean> {
  const raw = (v ?? {}) as Record<string, unknown>;
  const out = {} as Record<AlertChannel, boolean>;
  for (const c of ALERT_CHANNELS) out[c] = raw[c] === true;
  return out;
}

function cleanRule(v: unknown): RemoteRule {
  const raw = (v ?? {}) as Record<string, unknown>;
  return {
    id: str(raw.id, 80),
    email: str(raw.email, 200),
    phone: str(raw.phone, 40),
    pushoverUser: str(raw.pushoverUser, 80),
    pushoverToken: str(raw.pushoverToken, 80),
    channels: cleanChannels(raw.channels),
  };
}

function cleanHit(v: unknown): AlertHit {
  const raw = (v ?? {}) as Record<string, unknown>;
  const url = str(raw.url, 500);
  return {
    id: str(raw.id, 120),
    at: num(raw.at) ?? Date.now(),
    ruleId: str(raw.ruleId, 80),
    ruleName: str(raw.ruleName, 120),
    title: str(raw.title, 240),
    // Only ever link back to a marketplace listing. Without this the handler is
    // a general-purpose "send anyone a push containing any URL" relay.
    url: /^https:\/\/(www\.)?(ebay|mercari)\.com\//i.test(url) ? url : "",
    price: num(raw.price),
    spread: num(raw.spread),
    verdict: (raw.verdict ?? null) as AlertHit["verdict"],
    marketplace: str(raw.marketplace, 20),
    channels: Array.isArray(raw.channels)
      ? (raw.channels.filter((c): c is AlertChannel =>
          (ALERT_CHANNELS as readonly string[]).includes(c as string),
        ) as AlertChannel[])
      : [],
  };
}

/**
 * Fan out alert hits to the remote channels a rule asked for.
 *
 * Deliberately usable signed out — alert rules live on the device and guests are
 * a supported mode — so instead of a session gate this relies on:
 *   - `assertSameSiteRequest()`, which rejects scripted cross-site calls, so a
 *     third-party page cannot drive it;
 *   - strict validation, so the message body and link are not attacker-shaped;
 *   - a rate limit, so it cannot be run as a bulk relay.
 * Pushover credentials stay the caller's own — we never hold them.
 */
export const dispatchRemoteAlerts = createServerFn({ method: "POST" })
  .validator((input: { hits: AlertHit[]; rules: RemoteRule[] }) => ({
    hits: (Array.isArray(input?.hits) ? input.hits : []).slice(0, MAX_HITS).map(cleanHit),
    rules: (Array.isArray(input?.rules) ? input.rules : []).slice(0, MAX_RULES).map(cleanRule),
  }))
  .handler(async ({ data }): Promise<{ sent: AlertDelivery[] }> => {
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();

    const limit = rateLimit(serverFnClientKey("alerts"), 30, 60_000);
    if (!limit.ok) throw new RateLimitedError(limit.retryAfterMs);

    const byId = new Map(data.rules.map((r) => [r.id, r]));
    const sent: AlertDelivery[] = [];

    for (const hit of data.hits) {
      const rule = byId.get(hit.ruleId);
      if (!rule) continue;

      if (rule.channels.pushover && rule.pushoverUser && rule.pushoverToken) {
        try {
          const body = new URLSearchParams({
            token: rule.pushoverToken,
            user: rule.pushoverUser,
            title: `DealDex · ${rule.id === hit.ruleId ? hit.ruleName : "Alert"}`,
            message:
              `${hit.title}\n${hit.marketplace} ${hit.price != null ? `$${hit.price}` : ""}`.trim(),
            ...(hit.url ? { url: hit.url, url_title: "Open listing" } : {}),
          });
          const res = await fetch("https://api.pushover.net/1/messages.json", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
          });
          sent.push({
            hitId: hit.id,
            channel: "pushover",
            ok: res.ok,
            ...(res.ok ? {} : { reason: `Pushover returned ${res.status}` }),
          });
        } catch {
          sent.push({
            hitId: hit.id,
            channel: "pushover",
            ok: false,
            reason: "Could not reach Pushover",
          });
        }
      }

      // Report the truth: nothing is sent, so nothing is claimed.
      for (const channel of ["email", "sms"] as const) {
        if (!rule.channels[channel]) continue;
        if (channel === "email" && !rule.email) continue;
        if (channel === "sms" && !rule.phone) continue;
        sent.push({
          hitId: hit.id,
          channel,
          ok: false,
          reason: `${channel === "email" ? "Email" : "SMS"} delivery is not available yet.`,
        });
      }
    }

    return { sent };
  });

function cleanAutoBuyInput(value: unknown): AutoBuyConfig {
  const raw = (value ?? {}) as Partial<AutoBuyConfig>;
  const tz =
    typeof raw.buyerTimezone === "string" && raw.buyerTimezone.trim()
      ? raw.buyerTimezone.trim().slice(0, 80)
      : undefined;
  return {
    enabled: Boolean(raw.enabled),
    dryRun: raw.dryRun !== false,
    maxPriceCents: Math.max(
      0,
      Math.round(Number(raw.maxPriceCents ?? DEFAULT_AUTO_BUY.maxPriceCents)),
    ),
    minSpread: Math.max(0, Math.min(1, Number(raw.minSpread ?? DEFAULT_AUTO_BUY.minSpread))),
    maxMonthlyCents: Math.max(
      0,
      Math.round(Number(raw.maxMonthlyCents ?? DEFAULT_AUTO_BUY.maxMonthlyCents)),
    ),
    maxDailyCents: Math.max(
      0,
      Math.round(Number(raw.maxDailyCents ?? DEFAULT_AUTO_BUY.maxDailyCents)),
    ),
    coolHours: Math.max(0, Math.round(Number(raw.coolHours ?? DEFAULT_AUTO_BUY.coolHours))),
    marketplace: "ebay",
    ...(tz ? { buyerTimezone: tz } : {}),
  };
}

const AlertRuleChannelsSchema = z.strictObject({
  native: z.boolean().optional(),
  email: z.boolean().optional(),
  sms: z.boolean().optional(),
  pushover: z.boolean().optional(),
});

const AutoBuySchema = z.strictObject({
  enabled: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  maxPriceCents: z.number().optional(),
  minSpread: z.number().optional(),
  maxMonthlyCents: z.number().optional(),
  maxDailyCents: z.number().optional(),
  coolHours: z.number().optional(),
  marketplace: z.literal("ebay").optional(),
  buyerTimezone: z.string().optional(),
});

/**
 * Strict boundary schema for an alert rule arriving from a client.  Every
 * inbound payload is parsed with this before it reaches persistence; only
 * `parsed.data` is passed downstream (into `normalizeAlertRule`, which fills
 * defaults and clamps lengths on already-typed values).
 */
export const AlertRuleSchema = z.strictObject({
  id: z.string().optional(),
  enabled: z.boolean().optional(),
  name: z.string().optional(),
  keyword: z.string().optional(),
  marketplaces: z.array(z.enum(["ebay", "mercari"])).optional(),
  verdicts: z.array(z.enum(["steal", "good", "fair", "high", "avoid"])).optional(),
  minSpread: z.number().nullable().optional(),
  maxPrice: z.number().nullable().optional(),
  condition: z.enum(["any", "raw", "graded"]).optional(),
  channels: AlertRuleChannelsSchema.optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  pushoverUser: z.string().optional(),
  pushoverToken: z.string().optional(),
  autoBuy: AutoBuySchema.optional(),
});

export function normalizeAlertRule(raw: unknown): AlertRule {
  const parsed = AlertRuleSchema.safeParse(raw ?? {});
  const v = (parsed.success ? { ...parsed.data } : {}) as Record<string, unknown>;
  const marketplaces: ScanSource[] = Array.isArray(v.marketplaces)
    ? v.marketplaces.filter((m): m is ScanSource => m === "ebay" || m === "mercari")
    : ["ebay", "mercari"];
  const verdicts: Verdict[] = Array.isArray(v.verdicts)
    ? v.verdicts.filter(
        (x): x is Verdict =>
          x === "steal" || x === "good" || x === "fair" || x === "high" || x === "avoid",
      )
    : ["steal", "good"];
  return {
    id: str(v.id, 80) || crypto.randomUUID(),
    enabled: v.enabled !== false,
    name: str(v.name, 120) || "Alert",
    keyword: str(v.keyword, 200),
    marketplaces: marketplaces.length ? marketplaces : ["ebay", "mercari"],
    verdicts: verdicts.length ? verdicts : ["steal", "good"],
    minSpread: num(v.minSpread),
    maxPrice: num(v.maxPrice),
    condition: v.condition === "raw" || v.condition === "graded" ? v.condition : "any",
    channels: cleanChannels(v.channels),
    email: str(v.email, 200),
    phone: str(v.phone, 40),
    pushoverUser: str(v.pushoverUser, 80),
    pushoverToken: str(v.pushoverToken, 80),
    autoBuy: cleanAutoBuyInput(v.autoBuy),
  };
}

export function alertRuleRowToClient(row: AlertRuleRow): AlertRule {
  const marketplaces: ScanSource[] = (row.marketplaces ?? []).filter(
    (m): m is ScanSource => m === "ebay" || m === "mercari",
  );
  const verdicts: Verdict[] = (row.verdicts ?? []).filter(
    (x): x is Verdict =>
      x === "steal" || x === "good" || x === "fair" || x === "high" || x === "avoid",
  );
  return {
    id: row.id,
    enabled: Boolean(row.enabled),
    name: row.name,
    keyword: row.keyword,
    marketplaces: marketplaces.length ? marketplaces : ["ebay", "mercari"],
    verdicts: verdicts.length ? verdicts : ["steal", "good"],
    minSpread: row.min_spread == null ? null : Number(row.min_spread),
    maxPrice: row.max_price == null ? null : Number(row.max_price),
    condition: row.condition === "raw" || row.condition === "graded" ? row.condition : "any",
    channels: cleanChannels(row.channels),
    email: row.email ?? "",
    phone: row.phone ?? "",
    pushoverUser: row.pushover_user ?? "",
    // Never return the stored Pushover credential to a client.  Clients keep
    // the token in local secure storage and send it on sync; a sync that
    // sends an empty token preserves the stored one (see syncUserAlertRule).
    pushoverToken: "",
    autoBuy: cleanAutoBuyInput(row.auto_buy),
  };
}

export function alertRuleClientToRow(userId: string, rule: AlertRule): AlertRuleRow {
  return {
    user_id: userId,
    id: rule.id,
    enabled: rule.enabled,
    name: rule.name,
    keyword: rule.keyword,
    marketplaces: rule.marketplaces,
    verdicts: rule.verdicts,
    min_spread: rule.minSpread,
    max_price: rule.maxPrice,
    condition: rule.condition,
    channels: {
      native: Boolean(rule.channels.native),
      email: false,
      sms: false,
      pushover: Boolean(rule.channels.pushover),
    },
    email: rule.email,
    phone: rule.phone,
    pushover_user: rule.pushoverUser,
    pushover_token: rule.pushoverToken,
    auto_buy: rule.autoBuy as unknown as Record<string, unknown>,
  };
}

export const listUserAlertRules = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<AlertRule[]> => {
    const rows = await loadUserAlertRules(context.userId);
    return rows.map(alertRuleRowToClient);
  });

export const syncUserAlertRule = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: { rule: unknown }) => {
    const parsed = AlertRuleSchema.safeParse(input?.rule);
    if (!parsed.success) throw new Error("invalid alert rule payload");
    return { rule: normalizeAlertRule(parsed.data) };
  })
  .handler(async ({ context, data }) => {
    if (!data.rule.pushoverToken) {
      const existing = (await loadUserAlertRules(context.userId)).find(
        (r) => r.id === data.rule.id,
      );
      if (existing?.pushover_token) data.rule.pushoverToken = existing.pushover_token;
    }
    await upsertAlertRule(alertRuleClientToRow(context.userId, data.rule));
    return { ok: true as const, id: data.rule.id };
  });

const RemoveAlertRuleSchema = z.strictObject({ id: z.string().min(1).max(80) });

export const removeUserAlertRule = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: { id: string }) => {
    const parsed = RemoveAlertRuleSchema.safeParse(input ?? {});
    if (!parsed.success) throw new Error("invalid alert rule id payload");
    return { id: parsed.data.id };
  })
  .handler(async ({ context, data }) => {
    if (!data.id) return { ok: false as const };
    await deleteAlertRule(context.userId, data.id);
    return { ok: true as const };
  });
