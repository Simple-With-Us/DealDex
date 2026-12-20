import { createFileRoute } from "@tanstack/react-router";
import { randomUUID } from "node:crypto";
import { getSessionUser } from "@/lib/auth/verify.server";
import { ensureDbReady, getSql } from "@/lib/db";
import { CONDITIONS, GRADES, MARKETPLACES, VERDICTS } from "@/lib/tcg/types";
import { z } from "zod";

function bearer(request: Request): string | undefined {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m?.[1]?.trim();
}

function text(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function money(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.max(-1e9, Math.min(1e9, n)) : null;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(v as T) ? (v as T) : fallback;
}


const MoneyInput = z.union([z.number(), z.string()]);

/**
 * Strict boundary schema for a saved-appraisal payload.  The payload is
 * parsed before any field is read; the handler below only ever touches
 * `parsed.data`, never the raw request body.
 */
const SavedAppraisalSchema = z.strictObject({
  id: z.string().optional(),
  listingUrl: z.string().optional(),
  marketplace: z.enum(MARKETPLACES).optional(),
  listingTitle: z.string().optional(),
  listingPrice: MoneyInput.optional(),
  shipping: MoneyInput.optional(),
  condition: z.enum(CONDITIONS).optional(),
  grade: z.enum(GRADES).optional(),
  finish: z.string().nullable().optional(),
  cardId: z.string().optional(),
  cardName: z.string().optional(),
  setName: z.string().optional(),
  marketPrice: MoneyInput.nullable().optional(),
  allIn: MoneyInput.nullable().optional(),
  spread: MoneyInput.nullable().optional(),
  verdict: z.enum(VERDICTS).optional(),
});

type DbRow = {
  id: string;
  created_at: string;
  marketplace: string;
  listing_title: string;
  listing_url: string | null;
  listing_price: string | number;
  shipping: string | number;
  condition: string;
  grade: string;
  finish: string | null;
  card_id: string;
  card_name: string;
  set_name: string;
  market_price: string | number | null;
  all_in: string | number | null;
  spread: string | number | null;
  verdict: string;
};

export const Route = createFileRoute("/api/native/saved")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        await ensureDbReady();
        const user = await getSessionUser(bearer(request));
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const sql = await getSql();
        const rows = await sql<DbRow>`
          select id, created_at, marketplace, listing_title, listing_url,
                 listing_price, shipping, condition, grade, finish,
                 card_id, card_name, set_name, market_price, all_in, spread, verdict
          from appraisals
          where user_id = ${user.id}
          order by created_at desc
          limit 50
        `;
        return Response.json({
          rows: rows.map((r) => ({
            id: r.id,
            createdAt: r.created_at,
            marketplace: r.marketplace,
            listingTitle: r.listing_title,
            listingUrl: r.listing_url,
            listingPrice: Number(r.listing_price) || 0,
            shipping: Number(r.shipping) || 0,
            condition: r.condition,
            grade: r.grade,
            finish: r.finish,
            cardId: r.card_id,
            cardName: r.card_name,
            setName: r.set_name,
            marketPrice: r.market_price == null ? null : Number(r.market_price),
            allIn: r.all_in == null ? null : Number(r.all_in),
            spread: r.spread == null ? null : Number(r.spread),
            verdict: r.verdict,
          })),
        });
      },
      POST: async ({ request }) => {
        await ensureDbReady();
        const user = await getSessionUser(bearer(request));
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        let raw: unknown;
        try {
          raw = await request.json();
        } catch {
          return Response.json({ error: "invalid payload" }, { status: 400 });
        }
        const parsed = SavedAppraisalSchema.safeParse(raw);
        if (!parsed.success) {
          return Response.json({ error: "invalid payload" }, { status: 400 });
        }
        const data = parsed.data;
        const id = text(data.id, 80) || randomUUID();
        const url = text(data.listingUrl, 500);
        const marketplace = oneOf(data.marketplace, MARKETPLACES, "other");
        const listingTitle = text(data.listingTitle, 240);
        const listingUrl = /^https?:\/\//i.test(url) ? url : null;
        const listingPrice = money(data.listingPrice) ?? 0;
        const shipping = money(data.shipping) ?? 0;
        const condition = oneOf(data.condition, CONDITIONS, "NM");
        const grade = oneOf(data.grade, GRADES, "raw");
        const finish = text(data.finish, 60) || null;
        const cardId = text(data.cardId, 80);
        const cardName = text(data.cardName, 120);
        const setName = text(data.setName, 120);
        const marketPrice = money(data.marketPrice);
        const allIn = money(data.allIn);
        const spread = money(data.spread);
        const verdict = oneOf(data.verdict, VERDICTS, "fair");

        const sql = await getSql();
        await sql`
          insert into appraisals (
            id, user_id, marketplace, listing_title, listing_url, listing_price,
            shipping, condition, grade, finish, card_id, card_name, set_name,
            market_price, all_in, spread, verdict
          ) values (
            ${id}, ${user.id}, ${marketplace}, ${listingTitle},
            ${listingUrl}, ${listingPrice}, ${shipping}, ${condition},
            ${grade}, ${finish}, ${cardId}, ${cardName}, ${setName},
            ${marketPrice}, ${allIn}, ${spread}, ${verdict}
          )
          on conflict (user_id, id) do update set
            listing_price = excluded.listing_price,
            shipping = excluded.shipping,
            condition = excluded.condition,
            grade = excluded.grade,
            finish = excluded.finish,
            market_price = excluded.market_price,
            all_in = excluded.all_in,
            spread = excluded.spread,
            verdict = excluded.verdict
        `;
        return Response.json({ ok: true, id });
      },
      DELETE: async ({ request }) => {
        await ensureDbReady();
        const user = await getSessionUser(bearer(request));
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const url = new URL(request.url);
        const id = url.searchParams.get("id")?.trim().slice(0, 80) ?? "";
        if (!id) return Response.json({ error: "missing id" }, { status: 400 });
        const sql = await getSql();
        await sql`delete from appraisals where id = ${id} and user_id = ${user.id}`;
        return Response.json({ ok: true });
      },
    },
  },
});
