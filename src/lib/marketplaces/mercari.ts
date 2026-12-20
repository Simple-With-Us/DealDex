import { fetchBraveHtml, parseBraveListings } from "./brave";
import {
  ASSUMED_SHIPPING,
  BROWSER_HEADERS,
  SKIP_LISTING,
  decodeHtml,
  parseListedAt,
  parseMoney,
  titleMatchesQuery,
} from "./html";
import { fetchJina, parseJinaMercari } from "./jina";
import type { LiveListing } from "./types";
import { parseMercariSellerFromText } from "./seller";
import { MERCARI_SCAN_CAP } from "./caps";
import { defaultServerEnv } from "@/lib/server/app-settings";
import { fetchWithPool, proxyPoolEnabled } from "@/lib/server/proxy-pool";

export { MERCARI_SCAN_CAP };

function searchPhrase(query: string) {
  const q = query.trim();
  if (!q || /^(pokemon|pokémon)(\s+tcg)?$/i.test(q)) return "pokemon card";
  return /pokemon|pokémon/i.test(q) ? `${q} card` : `${q} pokemon card`;
}

export async function searchMercari(
  query: string,
  options: { userProxyUrl?: string | null } = {},
): Promise<LiveListing[]> {
  const phrase = searchPhrase(query);
  const targetUrl = `https://www.mercari.com/search/?keyword=${encodeURIComponent(phrase)}`;
  const env = options.userProxyUrl
    ? { ...defaultServerEnv(), PROXY_URL_LIST: options.userProxyUrl }
    : defaultServerEnv();

  // When a rotating/user proxy pool is configured, try direct Mercari HTML
  // through the pool first before public readers that get 403'd on datacenter IPs.
  if (proxyPoolEnabled(env)) {
    const proxied = await fetchWithPool(targetUrl, { headers: BROWSER_HEADERS }, env).catch(
      () => null,
    );
    if (proxied?.ok) {
      const parsed = parseMercariHtml(await proxied.text(), query);
      if (parsed.length) return parsed;
    }
  }

  const jina = await fetchJina(targetUrl);
  const fromJina = parseJinaMercari(jina, query);
  if (fromJina.length) return fromJina;

  const brave = await fetchBraveHtml(`${phrase} site:mercari.com/us/item`);
  const fromBrave = parseBraveListings(brave, query, "mercari");
  if (fromBrave.length) return fromBrave;

  const ddgRes = await fetch(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${phrase} site:mercari.com/us/item`)}`,
    { headers: BROWSER_HEADERS },
  ).catch(() => null);
  if (ddgRes?.ok) {
    const fromDdg = parseDdgMercari(await ddgRes.text(), query);
    if (fromDdg.length) return fromDdg;
  }

  // Last-resort direct fetch (useful outside datacenter IPs or if Jina/Brave throttle).
  const direct = await fetch(targetUrl, { headers: BROWSER_HEADERS }).catch(() => null);
  if (direct?.ok) {
    return parseMercariHtml(await direct.text(), query);
  }
  return [];
}

function collectMercariItemsFromJson(
  node: unknown,
  out: LiveListing[],
  seen: Set<string>,
  query: string,
  depth = 0,
): void {
  if (depth > 14 || out.length >= MERCARI_SCAN_CAP || !node) return;
  if (Array.isArray(node)) {
    for (const entry of node) {
      collectMercariItemsFromJson(entry, out, seen, query, depth + 1);
      if (out.length >= MERCARI_SCAN_CAP) break;
    }
    return;
  }
  if (typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const rawId =
    typeof obj.id === "string" ? obj.id : typeof obj.itemId === "string" ? obj.itemId : "";
  const rawName =
    typeof obj.name === "string" ? obj.name : typeof obj.title === "string" ? obj.title : "";
  if (/^m\d{8,}$/.test(rawId) && rawName.trim() && !seen.has(rawId)) {
    const title = decodeHtml(rawName).trim();
    if (!SKIP_LISTING.test(title) && titleMatchesQuery(title, query)) {
      let price: number | null = null;
      if (typeof obj.price === "number" && Number.isFinite(obj.price)) {
        // Mercari JSON prices can be in cents (integers >= 100) or USD strings/decimals.
        const raw = obj.price;
        price = raw >= 100 && Number.isInteger(raw) ? raw / 100 : raw;
      } else if (typeof obj.price === "string") {
        price = parseMoney(obj.price);
      }
      if (price != null && (price < 2.5 || price >= 1_000_000)) price = null;
      // Thumbnail URLs come from untrusted remote data: only ever accept
      // Mercari's own image host, never an arbitrary URL.
      const mercariImage = (v: unknown): string | null =>
        typeof v === "string" && /^https:\/\/u-mercari-images\.mercdn\.net\//i.test(v) ? v : null;
      let image: string | null = null;
      if (Array.isArray(obj.thumbnails)) {
        image = mercariImage(obj.thumbnails[0]);
      }
      if (
        !image &&
        Array.isArray(obj.photos) &&
        obj.photos[0] &&
        typeof obj.photos[0] === "object"
      ) {
        const p0 = obj.photos[0] as Record<string, unknown>;
        image = mercariImage(p0.thumbnail) ?? mercariImage(p0.imageUrl);
      }
      seen.add(rawId);
      out.push({
        id: rawId,
        marketplace: "mercari",
        title,
        url: `https://www.mercari.com/us/item/${rawId}/`,
        price,
        shipping: ASSUMED_SHIPPING.mercari,
        shippingEstimated: true,
        image: image ?? `https://u-mercari-images.mercdn.net/photos/${rawId}_1.jpg`,
        listedAt:
          typeof obj.created === "string"
            ? obj.created
            : typeof obj.createdAt === "string"
              ? obj.createdAt
              : null,
        seller: null,
      });
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") {
      collectMercariItemsFromJson(val, out, seen, query, depth + 1);
      if (out.length >= MERCARI_SCAN_CAP) break;
    }
  }
}

export function parseMercariHtml(html: string, query = ""): LiveListing[] {
  if (!html) return [];
  const out: LiveListing[] = [];
  const seen = new Set<string>();

  // 1. Embedded Next.js payload (__NEXT_DATA__)
  const nextData = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (nextData) {
    try {
      const parsed = JSON.parse(nextData) as unknown;
      collectMercariItemsFromJson(parsed, out, seen, query);
    } catch {
      /* fall through to anchor parsing */
    }
  }

  // 2. Fallback: parse /us/item/m... anchor blocks directly
  if (out.length < MERCARI_SCAN_CAP) {
    for (const m of html.matchAll(
      /<a[^>]+href="(?:https:\/\/www\.mercari\.com)?\/us\/item\/(m\d+)\/?[^"]*"[^>]*>([\s\S]{0,1200}?)<\/a>/gi,
    )) {
      const id = m[1]!;
      if (seen.has(id)) continue;
      const inner = m[2] ?? "";
      const img = inner.match(/(https:\/\/u-mercari-images\.mercdn\.net\/[^"'\s)]+)/)?.[1] ?? null;
      const alt = inner.match(/alt="([^"]{6,240})"/)?.[1];
      const text = decodeHtml(inner);
      const price = parseMoney(text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/)?.[1]);
      const title = decodeHtml(alt || text.replace(/\$[0-9,.]+/g, " "))
        .replace(/\s*[|\-–]\s*Mercari.*$/i, "")
        .trim();
      if (!title || SKIP_LISTING.test(title) || !titleMatchesQuery(title, query)) continue;
      seen.add(id);
      out.push({
        id,
        marketplace: "mercari",
        title,
        url: `https://www.mercari.com/us/item/${id}/`,
        price: price != null && price >= 2.5 && price < 1_000_000 ? price : null,
        shipping: ASSUMED_SHIPPING.mercari,
        shippingEstimated: true,
        image: img ?? `https://u-mercari-images.mercdn.net/photos/${id}_1.jpg`,
        listedAt: parseListedAt(text),
        seller: parseMercariSellerFromText(text),
      });
      if (out.length >= MERCARI_SCAN_CAP) break;
    }
  }

  return out;
}

export function parseDdgMercari(html: string, query = ""): LiveListing[] {
  const out: LiveListing[] = [];
  const seen = new Set<string>();
  const titles = [...html.matchAll(/class="result__a"[^>]*>([\s\S]*?)<\/a>/g)].map((m) =>
    decodeHtml(m[1] ?? ""),
  );
  const snips = [...html.matchAll(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g)].map((m) =>
    decodeHtml(m[1] ?? ""),
  );
  const ids: string[] = [];
  for (const m of html.matchAll(/mercari\.com\/us\/item\/(m\d+)/gi)) {
    const id = m[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  for (let i = 0; i < ids.length && out.length < MERCARI_SCAN_CAP; i++) {
    const title = (titles[i] || `Mercari listing ${ids[i]}`)
      .replace(/\s*[|\-–]\s*Mercari.*$/i, "")
      .trim();
    if (SKIP_LISTING.test(title) || !titleMatchesQuery(title, query)) continue;
    const snippet = snips[i] ?? "";
    out.push({
      id: ids[i]!,
      marketplace: "mercari",
      title,
      url: `https://www.mercari.com/us/item/${ids[i]}/`,
      price: parseMoney(
        (snippet.match(/\$([0-9,]+\.?\d*)/) ?? title.match(/\$([0-9,]+\.?\d*)/))?.[1],
      ),
      shipping: ASSUMED_SHIPPING.mercari,
      shippingEstimated: true,
      image: null,
      listedAt: parseListedAt(snippet),
      seller: parseMercariSellerFromText(snippet),
    });
  }
  return out;
}

export function mercariSearchPage(query: string) {
  const q = query.trim() || "pokemon card";
  return `https://www.mercari.com/search/?keyword=${encodeURIComponent(q)}`;
}
