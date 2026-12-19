import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEbayHtml } from "./ebay";
import { ASSUMED_SHIPPING, decodeHtml, parseShipping, significantTokens } from "./html";
import { parseMercariHtml } from "./mercari";

test("named HTML entities actually decode", () => {
  // Five of these replacements used to be no-ops (`&` -> `&`, `"` -> `"`, …)
  // because the source had itself been entity-decoded, so scraped titles
  // rendered as "Charizard &amp; Venusaur".
  assert.equal(decodeHtml("Charizard &amp; Venusaur"), "Charizard & Venusaur");
  assert.equal(decodeHtml("&quot;Shadowless&quot; Base"), '"Shadowless" Base');
  assert.equal(decodeHtml("Farfetch&apos;d Jungle"), "Farfetch'd Jungle");
  assert.equal(decodeHtml("5 &lt; 10 &gt; 3"), "5 < 10 > 3");
  assert.equal(decodeHtml("Pok&eacute;mon"), "Pokémon");
});

test("numeric entities decode in decimal and hex", () => {
  assert.equal(decodeHtml("Farfetch&#39;d"), "Farfetch'd");
  assert.equal(decodeHtml("Farfetch&#x27;d"), "Farfetch'd");
  assert.equal(decodeHtml("Pok&#233;mon"), "Pokémon");
});

test("tags are stripped and whitespace collapses", () => {
  assert.equal(decodeHtml("<b>Charizard</b>   Base   Set"), "Charizard Base Set");
});

test("an unknown entity is left alone rather than mangled", () => {
  assert.equal(decodeHtml("100&thisisnotanentity;"), "100&thisisnotanentity;");
});

test("free shipping reads as zero and is not an estimate", () => {
  assert.deepEqual(parseShipping("$12.00 Free delivery from United States", "ebay"), {
    amount: 0,
    estimated: false,
  });
});

test("a quoted shipping figure is read exactly", () => {
  const r = parseShipping("$120.00 +$4.47 delivery Charizard Base Set", "ebay");
  assert.deepEqual(r, { amount: 4.47, estimated: false });
});

test("a neighbouring listing's price does not become this one's shipping", () => {
  // The old pattern scanned 700 characters, which routinely spilled into the
  // next result, so an unrelated ask landed in the all-in as postage.
  const chunk = `$120.00 Buy It Now${" ".repeat(400)}$69.90 delivery`;
  const r = parseShipping(chunk, "ebay");
  assert.equal(r.estimated, true);
  assert.equal(r.amount, ASSUMED_SHIPPING.ebay);
});

test("an implausibly large shipping figure falls back to the disclosed default", () => {
  const r = parseShipping("$500.00 shipping", "mercari");
  assert.equal(r.estimated, true);
  assert.equal(r.amount, ASSUMED_SHIPPING.mercari);
});

test("no shipping line at all is marked as an estimate", () => {
  const r = parseShipping("Charizard Base Set Holo 4/102", "mercari");
  assert.equal(r.estimated, true);
  assert.equal(r.amount, ASSUMED_SHIPPING.mercari);
});

test("significantTokens drops generic Pokemon boilerplate", () => {
  assert.deepEqual(significantTokens("pokemon tcg card"), []);
  assert.deepEqual(significantTokens("Charizard Base Set"), ["charizard", "base", "set"]);
});

test("a neighbouring listing's free shipping does not zero this row's postage", () => {
  // The free-shipping test scanned the whole window, so a later result's
  // "Free delivery" beat this listing's own explicitly quoted amount.
  const chunk = `$120.00 +$8.99 delivery Charizard${" ".repeat(120)}NEXT Free delivery`;
  assert.deepEqual(parseShipping(chunk, "ebay"), { amount: 8.99, estimated: false });
});

test("free shipping still wins when it is this listing's own line", () => {
  const chunk = `$120.00 Free delivery Charizard${" ".repeat(120)}NEXT +$8.99 delivery`;
  assert.deepEqual(parseShipping(chunk, "ebay"), { amount: 0, estimated: false });
});

test("parseEbayHtml parses classic s-item cards in addition to s-card", () => {
  const html = `
    <li class="s-item s-item__pl-on-bottom">
      <a href="https://www.ebay.com/itm/123456789012?hash=item1">
        <img src="https://i.ebayimg.com/images/g/abc123/s-l500.jpg" alt="Charizard Base Set Holo 4/102" />
      </a>
      <div class="s-item__title"><span role="heading">Charizard Base Set Holo 4/102</span></div>
      <span class="s-item__price">$299.99</span>
      <span>Free shipping</span>
    </li>
  `;
  const rows = parseEbayHtml(html, "charizard");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, "123456789012");
  assert.equal(rows[0]?.price, 299.99);
  assert.equal(rows[0]?.shipping, 0);
  assert.equal(rows[0]?.image, "https://i.ebayimg.com/images/g/abc123/s-l500.jpg");
});

test("parseMercariHtml extracts items from __NEXT_DATA__ and anchor fallbacks", () => {
  const nextPayload = {
    props: {
      pageProps: {
        items: [
          {
            id: "m12345678901",
            name: "Charizard VMAX Shining Fates",
            price: 8500,
            thumbnails: ["https://u-mercari-images.mercdn.net/photos/m12345678901_1.jpg"],
          },
        ],
      },
    },
  };
  const html = `
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextPayload)}</script>
    <a href="https://www.mercari.com/us/item/m98765432109/">
      <img src="https://u-mercari-images.mercdn.net/photos/m98765432109_1.jpg" alt="Charizard Holo 4/102" />
      <span>$45.00</span>
    </a>
  `;
  const rows = parseMercariHtml(html, "charizard");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.id, "m12345678901");
  assert.equal(rows[0]?.price, 85);
  assert.equal(rows[1]?.id, "m98765432109");
  assert.equal(rows[1]?.price, 45);
});
