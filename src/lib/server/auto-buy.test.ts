import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScoredListing } from "@/lib/marketplaces/types";
import type { Appraisal, ParsedListing, Verdict } from "@/lib/tcg/types";
import type { AlertRule, AutoBuyConfig } from "@/lib/alerts/types";
import {
  AUTO_BUY_COOL_HOURS_MAX,
  AUTO_BUY_PRICE_CENTS_MIN,
  applyAutoBuy,
  bindFinalQuote,
  buyerTimeZoneOf,
  clampAutoBuy,
  createReservationBook,
  dayBoundary,
  dayBoundaryInTimeZone,
  evaluateAutoBuy,
  finalTotalCentsFromPricingSummary,
  isValidTimeZone,
  ledgerFromScanRuns,
  monthBoundary,
  monthBoundaryInTimeZone,
  outcomeUnknownHoldsFromPerRule,
  previewAutoBuy,
  reservationBookFromScanRuns,
  resolveDispatchOutcome,
  seedOutcomeUnknownHolds,
  tryReserve,
} from "./auto-buy";

function rule(overrides: Partial<AlertRule["autoBuy"]> = {}, rest: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "rule-1",
    enabled: true,
    name: "Steals",
    keyword: "",
    marketplaces: ["ebay"],
    verdicts: ["steal", "good"],
    minSpread: 0.1,
    maxPrice: null,
    condition: "any",
    channels: { native: true, email: false, sms: false, pushover: false },
    email: "",
    phone: "",
    pushoverUser: "",
    pushoverToken: "",
    autoBuy: {
      enabled: true,
      dryRun: true,
      maxPriceCents: 5000,
      minSpread: 0.18,
      maxMonthlyCents: 50000,
      maxDailyCents: 10000,
      coolHours: 24,
      marketplace: "ebay",
      ...overrides,
    },
    ...rest,
  };
}

function fullAppraisal(over: Partial<Appraisal> = {}): Appraisal {
  return {
    market: null,
    allIn: 25,
    spread: 0.25,
    dollarsOff: null,
    verdict: "steal",
    conditionMult: 1,
    gradeMult: 1,
    adjustedMarket: null,
    sellFeeRate: 0.13,
    estimatedNetIfSold: null,
    flipProfit: null,
    finish: null,
    verifiedMarket: null,
    rangeLow: null,
    rangeHigh: null,
    confidence: "high",
    sourcesUsed: 1,
    conflict: false,
    verifyNote: null,
    conflictDetail: null,
    ...over,
  };
}

function fullParsed(over: Partial<ParsedListing> = {}): ParsedListing {
  return {
    raw: "charizard",
    title: "Charizard PSA 10",
    url: "https://www.ebay.com/itm/1",
    marketplace: "ebay",
    price: 25,
    shipping: 0,
    condition: "NM",
    grade: "raw",
    finishHint: null,
    collectorNumber: null,
    setHint: null,
    nameQuery: "charizard",
    ...over,
  };
}

function row(over: { listing?: Partial<ScoredListing["listing"]>; appraisal?: Partial<Appraisal> | null; parsed?: Partial<ParsedListing>; } = {}): ScoredListing {
  const listing = {
    id: "v1|1|0",
    marketplace: "ebay" as const,
    title: "Charizard PSA 10",
    url: "https://www.ebay.com/itm/1",
    price: 25,
    shipping: 0,
    image: null,
    listedAt: null,
    ...over.listing,
  };
  const appraisal = over.appraisal === null ? null : fullAppraisal(over.appraisal ?? {});
  const parsed = fullParsed(over.parsed ?? {});
  return { listing, appraisal, parsed, card: null };
}

const NOW = Date.UTC(2026, 8, 20, 12, 0, 0); // 2026-09-20T12:00:00Z

function ledger(spentToday = 0, spentMonth = 0, recent = new Map<string, number>()) {
  return { recentListingIds: recent, spentTodayCents: spentToday, spentThisMonthCents: spentMonth };
}

describe("evaluateAutoBuy", () => {
  it("rejects when auto-buy is disabled", () => {
    const r = rule({ enabled: false });
    const d = evaluateAutoBuy(r, row(), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "disabled");
  });

  it("rejects when marketplace is not in the rule", () => {
    const r = rule({}, { marketplaces: ["mercari"] });
    const d = evaluateAutoBuy(r, row(), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "marketplace-not-in-rule");
  });

  it("accepts when all checks pass and returns cents", () => {
    const r = rule();
    const d = evaluateAutoBuy(r, row(), NOW, ledger());
    assert.equal(d.kind, "accept");
    if (d.kind === "accept") assert.equal(d.allInCents, 2500);
  });

  it("rejects when spread is below the cap", () => {
    const r = rule({ minSpread: 0.5 });
    const d = evaluateAutoBuy(r, row({ appraisal: { spread: 0.3 } }), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "spread-too-low");
  });

  it("rejects when no appraisal or no spread", () => {
    const r = rule();
    const noAppraisal = evaluateAutoBuy(r, row({ appraisal: null }), NOW, ledger());
    assert.equal(noAppraisal.kind, "reject");
    if (noAppraisal.kind === "reject") assert.equal(noAppraisal.reason, "no-appraisal");

    const noSpread = evaluateAutoBuy(r, row({ appraisal: { spread: null } }), NOW, ledger());
    assert.equal(noSpread.kind, "reject");
    if (noSpread.kind === "reject") assert.equal(noSpread.reason, "no-spread");
  });

  it("rejects when all-in (price + shipping) is above the cap", () => {
    const r = rule({ maxPriceCents: 2000 });
    const d = evaluateAutoBuy(r, row({ listing: { price: 30, shipping: 0 } }), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "all-in-too-high");
  });

  it("rejects when listing id is on cooldown", () => {
    const r = rule({ coolHours: 12 });
    const recent = new Map([["v1|1|0", NOW - 3_600_000]]);
    const d = evaluateAutoBuy(r, row(), NOW, { ...ledger(), recentListingIds: recent });
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "cooldown");
  });

  it("rejects when daily cap would be exceeded", () => {
    const r = rule({ maxPriceCents: 5000, maxDailyCents: 3000 });
    const d = evaluateAutoBuy(r, row(), NOW, ledger(2800));
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "daily-cap-reached");
  });

  it("rejects when monthly cap would be exceeded", () => {
    const r = rule({ maxPriceCents: 5000, maxMonthlyCents: 3000 });
    const d = evaluateAutoBuy(r, row(), NOW, ledger(0, 4800));
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "monthly-cap-reached");
  });

  it("rejects verdict outside the rule's allowed list", () => {
    const r = rule({}, { verdicts: ["steal"] as Verdict[] });
    const d = evaluateAutoBuy(r, row({ appraisal: { verdict: "good" } }), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "verdict-not-in-rule");
  });

  it("rejects condition mismatch", () => {
    const rawRule = rule({}, { condition: "raw" });
    const d = evaluateAutoBuy(rawRule, row({ parsed: { grade: "PSA 10" } }), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "condition-not-in-rule");

    const gradedRule = rule({}, { condition: "graded" });
    const d2 = evaluateAutoBuy(gradedRule, row(), NOW, ledger());
    assert.equal(d2.kind, "reject");
    if (d2.kind === "reject") assert.equal(d2.reason, "condition-not-in-rule");
  });

  it("rejects when price is missing", () => {
    const r = rule();
    const d = evaluateAutoBuy(r, row({ listing: { price: null } }), NOW, ledger());
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "no-price");
  });
});

describe("applyAutoBuy", () => {
  it("mutates the ledger with accepted totals and recent id", () => {
    const led = ledger();
    const d = evaluateAutoBuy(rule(), row(), NOW, led);
    assert.equal(d.kind, "accept");
    if (d.kind === "accept") applyAutoBuy(d, led, NOW);
    assert.equal(led.spentTodayCents, 2500);
    assert.equal(led.spentThisMonthCents, 2500);
    assert.equal(led.recentListingIds.get("v1|1|0"), NOW);
  });

  it("is a no-op for rejected decisions", () => {
    const led = ledger();
    const d = evaluateAutoBuy(rule({ enabled: false }), row(), NOW, led);
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") applyAutoBuy(d, led, NOW);
    assert.equal(led.spentTodayCents, 0);
    assert.equal(led.spentThisMonthCents, 0);
    assert.equal(led.recentListingIds.size, 0);
  });
});

describe("previewAutoBuy", () => {
  it("filters rows in deterministic cap order, then stops at the daily cap", () => {
    const r = rule({ maxDailyCents: 8000, maxPriceCents: 5000 });
    const rows: ScoredListing[] = [
      row({ listing: { id: "a", price: 30, shipping: 0 } }),
      row({ listing: { id: "b", price: 35, shipping: 0 } }),
      row({ listing: { id: "c", price: 40, shipping: 0 } }),
    ];
    const { accepted, rejected } = previewAutoBuy(r, rows, NOW);
    // All-in cents: a=3000, b=3500, c=4000.  Daily cap=8000 -> a+b accepted, c rejected.
    assert.equal(accepted.length, 2);
    assert.equal(accepted[0]!.listing.id, "a");
    assert.equal(accepted[1]!.listing.id, "b");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0]!.reason, "daily-cap-reached");
    assert.equal(rejected[0]!.row.listing.id, "c");
  });

  it("treats dryRun=true as still-allowed (the order call is gated elsewhere)", () => {
    const r = rule({ dryRun: true });
    const { accepted } = previewAutoBuy(r, [row()], NOW);
    assert.equal(accepted.length, 1);
  });
});

describe("clampAutoBuy", () => {
  it("clamps price and cool hours to the safe ranges", () => {
    const cfg = clampAutoBuy({
      maxPriceCents: -100,
      coolHours: 1_000_000,
      minSpread: 2,
      maxDailyCents: 999_999_999,
      maxMonthlyCents: -1,
      enabled: true,
      dryRun: false,
    });
    assert.equal(cfg.maxPriceCents, AUTO_BUY_PRICE_CENTS_MIN);
    assert.equal(cfg.coolHours, AUTO_BUY_COOL_HOURS_MAX);
    assert.equal(cfg.minSpread, 1);
    assert.equal(cfg.maxDailyCents, 1_000_000);
    assert.equal(cfg.maxMonthlyCents, 0);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.dryRun, false);
    assert.equal(cfg.marketplace, "ebay");
  });

  it("treats any non-`false` dryRun value as the safe dry-run default", () => {
    assert.equal(clampAutoBuy({ dryRun: undefined }).dryRun, true);
    assert.equal(clampAutoBuy({ dryRun: 0 as unknown as boolean }).dryRun, true);
    assert.equal(clampAutoBuy({ dryRun: null as unknown as boolean }).dryRun, true);
    assert.equal(clampAutoBuy({ dryRun: false }).dryRun, false);
  });

  it("passes valid input through with safe defaults filled in", () => {
    const cfg = clampAutoBuy({} satisfies Partial<AutoBuyConfig>);
    assert.equal(cfg.coolHours, 24);
    assert.equal(cfg.maxPriceCents, 5000);
    assert.equal(cfg.dryRun, true);
    assert.equal(cfg.marketplace, "ebay");
  });
});
describe("ledgerFromScanRuns — cross-tick cap hydration (DD-366)", () => {
  const iso = (ms: number) => new Date(ms).toISOString();

  it("sums non-dry-run totals into today and month windows", () => {
    const runs = [
      { started_at: iso(dayBoundary(NOW) + 60_000), total_cents: 3000, dry_run: false },
      { started_at: iso(monthBoundary(NOW) + 60_000), total_cents: 2000, dry_run: false },
    ];
    // The month-window row may also fall inside today depending on the
    // calendar; assert against the boundaries rather than fixed numbers
    // for the month total, and exactly for the split when it does not.
    const led = ledgerFromScanRuns(runs, NOW);
    const monthRowAlsoToday = monthBoundary(NOW) + 60_000 >= dayBoundary(NOW);
    assert.equal(led.spentThisMonthCents, 5000);
    assert.equal(led.spentTodayCents, monthRowAlsoToday ? 5000 : 3000);
    assert.equal(led.recentListingIds.size, 0);
  });

  it("never counts dry-run runs as spend", () => {
    const runs = [{ started_at: iso(NOW - 60_000), total_cents: 9000, dry_run: true }];
    const led = ledgerFromScanRuns(runs, NOW);
    assert.equal(led.spentTodayCents, 0);
    assert.equal(led.spentThisMonthCents, 0);
  });

  it("ignores rows before the month boundary and rows with bad data", () => {
    const runs = [
      { started_at: iso(monthBoundary(NOW) - 60_000), total_cents: 7000, dry_run: false },
      { started_at: "not-a-date", total_cents: 7000, dry_run: false },
      { started_at: iso(NOW - 60_000), total_cents: -500, dry_run: false },
    ];
    const led = ledgerFromScanRuns(runs, NOW);
    assert.equal(led.spentTodayCents, 0);
    assert.equal(led.spentThisMonthCents, 0);
  });

  it("a hydrated ledger makes evaluateAutoBuy enforce the daily cap across ticks", () => {
    // A prior real run today already spent 8000 of the 10000 daily cap;
    // the default fixture row costs 2500 all-in, so it must be rejected
    // even though this tick's own ledger started empty.
    const runs = [{ started_at: iso(NOW - 3_600_000), total_cents: 8000, dry_run: false }];
    const led = ledgerFromScanRuns(runs, NOW);
    const d = evaluateAutoBuy(rule(), row(), NOW, led);
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "daily-cap-reached");
  });

  it("a hydrated ledger makes evaluateAutoBuy enforce the monthly cap across ticks", () => {
    // Spend earlier this month (not today) fills the monthly cap.
    const earlierThisMonth = monthBoundary(NOW) + 60_000;
    assert.ok(earlierThisMonth < dayBoundary(NOW) || dayBoundary(NOW) === monthBoundary(NOW));
    const runs = [{ started_at: iso(earlierThisMonth), total_cents: 49000, dry_run: false }];
    const led = ledgerFromScanRuns(runs, NOW);
    const d = evaluateAutoBuy(rule({ maxDailyCents: 1_000_000 }), row(), NOW, led);
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "monthly-cap-reached");
  });
});

describe("bindFinalQuote — final all-in quote binding (DD-366 phase 2)", () => {
  it("refuses the $94 preview / $101 final case against a $100 cap", () => {
    const b = bindFinalQuote({ previewAllInCents: 9400, finalTotalCents: 10100, capCents: 10000 });
    assert.equal(b.kind, "refused");
    if (b.kind === "refused") {
      assert.equal(b.reason, "final-quote-over-cap");
      assert.equal(b.finalTotalCents, 10100);
      assert.equal(b.previewAllInCents, 9400);
      assert.equal(b.capCents, 10000);
    }
  });

  it("binds when the final total matches the preview and is within the cap", () => {
    const b = bindFinalQuote({ previewAllInCents: 9400, finalTotalCents: 9400, capCents: 10000 });
    assert.equal(b.kind, "bound");
    if (b.kind === "bound") assert.equal(b.finalTotalCents, 9400);
  });

  it("binds at exactly the cap", () => {
    const b = bindFinalQuote({ previewAllInCents: 10000, finalTotalCents: 10000, capCents: 10000 });
    assert.equal(b.kind, "bound");
  });

  it("fails closed when the final total is missing or unbindable", () => {
    for (const finalTotalCents of [null, undefined, NaN, 0, -500]) {
      const b = bindFinalQuote({ previewAllInCents: 9400, finalTotalCents, capCents: 10000 });
      assert.equal(b.kind, "refused");
      if (b.kind === "refused") assert.equal(b.reason, "final-quote-missing");
    }
  });

  it("fails closed when the final total changed from the preview, even under the cap", () => {
    const b = bindFinalQuote({ previewAllInCents: 9400, finalTotalCents: 9500, capCents: 10000 });
    assert.equal(b.kind, "refused");
    if (b.kind === "refused") assert.equal(b.reason, "final-quote-changed");
  });
});

describe("finalTotalCentsFromPricingSummary (DD-366 phase 2)", () => {
  it("reads a Money-shaped pricingSummary.total into cents", () => {
    assert.equal(
      finalTotalCentsFromPricingSummary({ total: { value: "101.00", currency: "USD" } }),
      10100,
    );
    assert.equal(finalTotalCentsFromPricingSummary({ total: { value: "94.00" } }), 9400);
  });

  it("accepts a bare string or number total", () => {
    assert.equal(finalTotalCentsFromPricingSummary({ total: "94.00" }), 9400);
    assert.equal(finalTotalCentsFromPricingSummary({ total: 94 }), 9400);
  });

  it("returns null for absent or unparseable totals so the binding fails closed", () => {
    assert.equal(finalTotalCentsFromPricingSummary(null), null);
    assert.equal(finalTotalCentsFromPricingSummary({}), null);
    assert.equal(finalTotalCentsFromPricingSummary({ total: { value: "soon" } }), null);
    assert.equal(finalTotalCentsFromPricingSummary({ total: { value: "0.00" } }), null);
  });

  it("end to end: a $101 pricingSummary total refuses against the $100 cap", () => {
    const finalTotalCents = finalTotalCentsFromPricingSummary({
      total: { value: "101.00", currency: "USD" },
    });
    const b = bindFinalQuote({ previewAllInCents: 9400, finalTotalCents, capCents: 10000 });
    assert.equal(b.kind, "refused");
    if (b.kind === "refused") assert.equal(b.reason, "final-quote-over-cap");
  });
});

describe("tryReserve — cross-filter reservation (DD-366 phase 2)", () => {
  it("Jet's case: $40 left, two $30 contenders across filters — at most one reservation", () => {
    // Daily cap $100 with $60 already reserved today leaves $40; two
    // overlapping filters each present a $30 candidate.
    const book = createReservationBook({ reservedTodayCents: 6000 });
    const filterA = rule({ maxDailyCents: 10000 }, { id: "rule-a" });
    const filterB = rule({ maxDailyCents: 10000 }, { id: "rule-b" });
    const first = tryReserve(book, { rule: filterA, listingId: "card-1", allInCents: 3000, now: NOW });
    assert.equal(first.kind, "reserved");
    const second = tryReserve(book, { rule: filterB, listingId: "card-2", allInCents: 3000, now: NOW });
    assert.equal(second.kind, "refused");
    if (second.kind === "refused") assert.equal(second.reason, "card-slot-claimed");
    assert.equal(book.reservations.size, 1);
    assert.equal(book.reservedTodayCents, 9000);
    assert.equal(book.cardClaimedByRuleId, "rule-a");
  });

  it("one card per buyer per day across filters, even when both filters have huge caps", () => {
    const book = createReservationBook();
    const filterA = rule({ maxDailyCents: 1_000_000, maxMonthlyCents: 10_000_000 }, { id: "rule-a" });
    const filterB = rule({ maxDailyCents: 1_000_000, maxMonthlyCents: 10_000_000 }, { id: "rule-b" });
    assert.equal(
      tryReserve(book, { rule: filterA, listingId: "card-1", allInCents: 2000, now: NOW }).kind,
      "reserved",
    );
    const second = tryReserve(book, { rule: filterB, listingId: "card-2", allInCents: 2000, now: NOW });
    assert.equal(second.kind, "refused");
    if (second.kind === "refused") assert.equal(second.reason, "card-slot-claimed");
  });

  it("the shared book enforces the daily budget across filters, not per filter", () => {
    // $80 already reserved today against a $100 daily cap leaves $20; a
    // $30 candidate from a second filter refuses on the shared budget
    // even though that filter's own ledger is empty and the card slot
    // was not claimed by a reservation in this pass.
    const book = createReservationBook({ reservedTodayCents: 8000 });
    const filterB = rule({ maxDailyCents: 10000 }, { id: "rule-b" });
    const attempt = tryReserve(book, { rule: filterB, listingId: "card-9", allInCents: 3000, now: NOW });
    assert.equal(attempt.kind, "refused");
    if (attempt.kind === "refused") assert.equal(attempt.reason, "daily-cap-reached");
    assert.equal(book.reservations.size, 0);
  });

  it("the shared book enforces the monthly budget across filters", () => {
    const book = createReservationBook({ reservedThisMonthCents: 49000 });
    const filterB = rule({ maxDailyCents: 1_000_000, maxMonthlyCents: 50000 }, { id: "rule-b" });
    const attempt = tryReserve(book, { rule: filterB, listingId: "card-9", allInCents: 3000, now: NOW });
    assert.equal(attempt.kind, "refused");
    if (attempt.kind === "refused") assert.equal(attempt.reason, "monthly-cap-reached");
  });

  it("the same listing cannot be reserved twice in one pass", () => {
    const book = createReservationBook();
    const filterA = rule({}, { id: "rule-a" });
    assert.equal(
      tryReserve(book, { rule: filterA, listingId: "card-1", allInCents: 2000, now: NOW }).kind,
      "reserved",
    );
    const again = tryReserve(book, { rule: filterA, listingId: "card-1", allInCents: 2000, now: NOW });
    assert.equal(again.kind, "refused");
    if (again.kind === "refused") assert.equal(again.reason, "listing-already-reserved");
    assert.equal(book.reservations.size, 1);
    assert.equal(book.reservedTodayCents, 2000);
  });

  it("a refused attempt mutates nothing", () => {
    const book = createReservationBook({ reservedTodayCents: 8000 });
    const filterA = rule({ maxDailyCents: 10000 }, { id: "rule-a" });
    tryReserve(book, { rule: filterA, listingId: "card-1", allInCents: 3000, now: NOW });
    assert.equal(book.reservations.size, 0);
    assert.equal(book.reservedTodayCents, 8000);
    assert.equal(book.reservedThisMonthCents, 0);
    assert.equal(book.cardClaimedByRuleId, null);
  });
});

describe("reservationBookFromScanRuns — buyer-wide seed (DD-366 phase 2)", () => {
  const iso = (ms: number) => new Date(ms).toISOString();

  it("seeds the shared budgets from the buyer's persisted non-dry-run spend", () => {
    const runs = [
      { started_at: iso(NOW - 3_600_000), total_cents: 6000, dry_run: false },
      { started_at: iso(NOW - 1_800_000), total_cents: 9000, dry_run: true },
    ];
    const book = reservationBookFromScanRuns(runs, NOW);
    assert.equal(book.reservedTodayCents, 6000);
    assert.equal(book.reservedThisMonthCents, 6000);
    assert.equal(book.cardClaimedByRuleId, null);
    assert.equal(book.reservations.size, 0);
  });

  it("persisted spend through one filter shrinks what another filter can reserve", () => {
    // $60 of today's $100 daily cap already spent (persisted, any rule);
    // a $30 candidate from a second filter reserves, leaving the shared
    // budget at $90 — and the card slot is then claimed for the pass.
    const book = reservationBookFromScanRuns(
      [{ started_at: iso(NOW - 3_600_000), total_cents: 6000, dry_run: false }],
      NOW,
    );
    const filterB = rule({ maxDailyCents: 10000 }, { id: "rule-b" });
    const ok = tryReserve(book, { rule: filterB, listingId: "card-1", allInCents: 3000, now: NOW });
    assert.equal(ok.kind, "reserved");
    assert.equal(book.reservedTodayCents, 9000);
    // The next candidate from any other filter now refuses: the card
    // slot is claimed for this pass.
    const filterA = rule({ maxDailyCents: 10000 }, { id: "rule-a" });
    const no = tryReserve(book, { rule: filterA, listingId: "card-2", allInCents: 2000, now: NOW });
    assert.equal(no.kind, "refused");
    if (no.kind === "refused") assert.equal(no.reason, "card-slot-claimed");
  });

  it("persisted spend alone can exhaust the shared daily budget for every filter", () => {
    const book = reservationBookFromScanRuns(
      [{ started_at: iso(NOW - 3_600_000), total_cents: 8500, dry_run: false }],
      NOW,
    );
    const filterB = rule({ maxDailyCents: 10000 }, { id: "rule-b" });
    const attempt = tryReserve(book, { rule: filterB, listingId: "card-1", allInCents: 3000, now: NOW });
    assert.equal(attempt.kind, "refused");
    if (attempt.kind === "refused") assert.equal(attempt.reason, "daily-cap-reached");
  });
});

// ---------------------------------------------------------------------------
// DD-366 phase-2 criterion 3 — the unknown-outcome rule.  A dispatched
// attempt whose outcome is unknown resolves to HELD by rule: reservation,
// budget, card slot, and listing lock stay in force, the listing is never
// automatically dispatched a second time, and only an authoritative
// placed / not-placed outcome moves it (confirmed / released).  Stub-only:
// no dispatch exists in the dry-run build, so the lifecycle is exercised
// through the same bookkeeping and persisted records a dispatch will use.
// ---------------------------------------------------------------------------

describe("resolveDispatchOutcome — unknown-outcome rule (DD-366 criterion 3)", () => {
  function reservedBook() {
    const book = createReservationBook();
    const r = rule({}, { id: "rule-a" });
    const attempt = tryReserve(book, { rule: r, listingId: "card-1", allInCents: 3000, now: NOW });
    assert.equal(attempt.kind, "reserved");
    return { book, r };
  }

  it("an unknown outcome holds the reservation, the budget, and the card slot", () => {
    const { book } = reservedBook();
    const res = resolveDispatchOutcome(book, {
      listingId: "card-1",
      outcome: "unknown",
      now: NOW + 1000,
    });
    assert.deepEqual(res, { kind: "held", listingId: "card-1", reason: "outcome-unknown" });
    assert.equal(book.reservations.get("card-1")?.state, "outcome-unknown");
    assert.equal(book.reservations.get("card-1")?.outcomeUnknownAtMs, NOW + 1000);
    assert.equal(book.reservedTodayCents, 3000);
    assert.equal(book.reservedThisMonthCents, 3000);
    assert.equal(book.cardClaimedByRuleId, "rule-a");
  });

  it("a held listing is never re-dispatched — any filter's retry refuses listing-outcome-unknown", () => {
    const { book } = reservedBook();
    resolveDispatchOutcome(book, { listingId: "card-1", outcome: "unknown", now: NOW + 1000 });
    const other = rule({ maxDailyCents: 1_000_000, maxMonthlyCents: 10_000_000 }, { id: "rule-b" });
    const retry = tryReserve(book, {
      rule: other,
      listingId: "card-1",
      allInCents: 3000,
      now: NOW + 2000,
    });
    assert.equal(retry.kind, "refused");
    if (retry.kind === "refused") assert.equal(retry.reason, "listing-outcome-unknown");
    assert.equal(book.reservations.size, 1);
  });

  it("recording unknown twice changes nothing but the hold timestamp", () => {
    const { book } = reservedBook();
    resolveDispatchOutcome(book, { listingId: "card-1", outcome: "unknown", now: NOW + 1000 });
    const res = resolveDispatchOutcome(book, {
      listingId: "card-1",
      outcome: "unknown",
      now: NOW + 5000,
    });
    assert.equal(res.kind, "held");
    assert.equal(book.reservations.get("card-1")?.outcomeUnknownAtMs, NOW + 5000);
    assert.equal(book.reservedTodayCents, 3000);
    assert.equal(book.reservedThisMonthCents, 3000);
  });

  it("authoritative placed confirms the hold: spend stands and the listing stays locked", () => {
    const { book, r } = reservedBook();
    resolveDispatchOutcome(book, { listingId: "card-1", outcome: "unknown", now: NOW + 1000 });
    const res = resolveDispatchOutcome(book, {
      listingId: "card-1",
      outcome: "placed",
      now: NOW + 2000,
    });
    assert.deepEqual(res, { kind: "confirmed", listingId: "card-1" });
    assert.equal(book.reservations.get("card-1")?.state, "confirmed");
    assert.equal(book.reservedTodayCents, 3000);
    const retry = tryReserve(book, { rule: r, listingId: "card-1", allInCents: 3000, now: NOW + 3000 });
    assert.equal(retry.kind, "refused");
    if (retry.kind === "refused") assert.equal(retry.reason, "listing-already-reserved");
  });

  it("authoritative not-placed is the only release: cents and the card slot come back", () => {
    const { book } = reservedBook();
    resolveDispatchOutcome(book, { listingId: "card-1", outcome: "unknown", now: NOW + 1000 });
    const res = resolveDispatchOutcome(book, {
      listingId: "card-1",
      outcome: "not-placed",
      now: NOW + 2000,
    });
    assert.deepEqual(res, { kind: "released", listingId: "card-1" });
    assert.equal(book.reservations.size, 0);
    assert.equal(book.reservedTodayCents, 0);
    assert.equal(book.reservedThisMonthCents, 0);
    assert.equal(book.cardClaimedByRuleId, null);
    const again = tryReserve(book, {
      rule: rule({}, { id: "rule-b" }),
      listingId: "card-1",
      allInCents: 3000,
      now: NOW + 3000,
    });
    assert.equal(again.kind, "reserved");
  });

  it("an outcome for a listing with no reservation is a deterministic no-op", () => {
    const book = createReservationBook();
    const res = resolveDispatchOutcome(book, { listingId: "nope", outcome: "unknown", now: NOW });
    assert.deepEqual(res, { kind: "no-reservation", listingId: "nope" });
    assert.equal(book.reservations.size, 0);
    assert.equal(book.reservedTodayCents, 0);
  });
});

describe("outcome-unknown holds across restarts (DD-366 criterion 3)", () => {
  const NY = "America/New_York";

  it("the dry-run flow: unknown outcome in one tick is still held after a restart re-seed", () => {
    // Tick 1: reserve, dispatch (stubbed), outcome unknown → held.
    const book1 = createReservationBook();
    const r = rule({}, { id: "rule-a" });
    assert.equal(
      tryReserve(book1, { rule: r, listingId: "card-1", allInCents: 3000, now: NOW }).kind,
      "reserved",
    );
    const res = resolveDispatchOutcome(book1, {
      listingId: "card-1",
      outcome: "unknown",
      now: NOW + 60_000,
    });
    assert.equal(res.kind, "held");
    // The tick persists its per-rule record; a restart rebuilds the book
    // from the persisted records alone.
    const persisted = [
      {
        ruleId: "rule-a",
        accepted: 1,
        rejected: 0,
        totalCents: 3000,
        reservations: [
          {
            listingId: "card-1",
            ruleId: "rule-a",
            allInCents: 3000,
            state: "outcome-unknown",
            reservedAtMs: NOW,
            outcomeUnknownAtMs: NOW + 60_000,
          },
        ],
      },
    ];
    const holds = outcomeUnknownHoldsFromPerRule(persisted, new Set(["rule-a"]));
    assert.equal(holds.length, 1);
    const book2 = createReservationBook();
    seedOutcomeUnknownHolds(book2, holds, NOW + 3_600_000);
    // Resolved outcome after the restart: still held — the retry is
    // refused and no second order is dispatched.
    const retry = tryReserve(book2, {
      rule: r,
      listingId: "card-1",
      allInCents: 3000,
      now: NOW + 3_600_000,
    });
    assert.equal(retry.kind, "refused");
    if (retry.kind === "refused") assert.equal(retry.reason, "listing-outcome-unknown");
    assert.equal(book2.reservedTodayCents, 3000);
    assert.equal(book2.cardClaimedByRuleId, "rule-a");
  });

  it("later ticks' outcomeUnknownHolds records rebuild the same lock", () => {
    const laterTick = [
      {
        ruleId: "rule-a",
        accepted: 0,
        rejected: 1,
        totalCents: 0,
        outcomeUnknownHolds: [
          {
            listingId: "card-1",
            ruleId: "rule-a",
            allInCents: 3000,
            reservedAtMs: NOW,
            outcomeUnknownAtMs: NOW + 60_000,
            resolution: "held",
          },
        ],
      },
    ];
    const holds = outcomeUnknownHoldsFromPerRule(laterTick, new Set(["rule-a"]));
    assert.equal(holds.length, 1);
    assert.equal(holds[0]?.listingId, "card-1");
  });

  it("extraction ignores other buyers' rules, non-hold states, and malformed records", () => {
    const junk: unknown[] = [
      {
        ruleId: "rule-a",
        reservations: [
          { listingId: "x", ruleId: "rule-b", allInCents: 100, state: "outcome-unknown", reservedAtMs: NOW },
        ],
      },
      {
        ruleId: "rule-a",
        reservations: [
          { listingId: "y", ruleId: "rule-a", allInCents: 100, state: "reserved", reservedAtMs: NOW },
        ],
      },
      {
        ruleId: "rule-a",
        reservations: [
          { listingId: "z", ruleId: "rule-a", allInCents: -5, state: "outcome-unknown", reservedAtMs: NOW },
        ],
      },
      { ruleId: "rule-a", reservations: "nope" },
      null,
      42,
      "nope",
    ];
    assert.deepEqual(outcomeUnknownHoldsFromPerRule(junk, new Set(["rule-a"])), []);
    assert.deepEqual(outcomeUnknownHoldsFromPerRule("nope", new Set(["rule-a"])), []);
  });

  it("a hold from a prior day keeps the listing locked without consuming today's budget or card slot", () => {
    // Reserved yesterday (buyer time), still unreconciled.
    const yesterday = dayBoundaryInTimeZone(NOW, NY) - 3_600_000;
    const book = createReservationBook();
    seedOutcomeUnknownHolds(
      book,
      [
        {
          listingId: "card-1",
          ruleId: "rule-a",
          allInCents: 3000,
          reservedAtMs: yesterday,
          state: "outcome-unknown",
          outcomeUnknownAtMs: yesterday + 1000,
        },
      ],
      NOW,
      NY,
    );
    assert.equal(book.reservedTodayCents, 0);
    assert.equal(book.cardClaimedByRuleId, null);
    const retry = tryReserve(book, {
      rule: rule({}, { id: "rule-a" }),
      listingId: "card-1",
      allInCents: 3000,
      now: NOW,
    });
    assert.equal(retry.kind, "refused");
    if (retry.kind === "refused") assert.equal(retry.reason, "listing-outcome-unknown");
    // Releasing that prior-day hold does not subtract from today's totals.
    const res = resolveDispatchOutcome(book, {
      listingId: "card-1",
      outcome: "not-placed",
      now: NOW,
      timeZone: NY,
    });
    assert.equal(res.kind, "released");
    assert.equal(book.reservedTodayCents, 0);
    assert.equal(book.reservations.size, 0);
  });
});

// ---------------------------------------------------------------------------
// DD-366 phase-2 criterion 4 — explicit buyer timezone.  Day and month cap
// windows are evaluated in the buyer's recorded IANA timezone; with none
// recorded (or an invalid one) the windows stay server-local, exactly the
// behavior before the field existed.
// ---------------------------------------------------------------------------

describe("buyer timezone boundaries (DD-366 criterion 4)", () => {
  const NY = "America/New_York";

  it("validates IANA names and resolves the buyer's recorded zone", () => {
    assert.equal(isValidTimeZone("America/New_York"), true);
    assert.equal(isValidTimeZone("UTC"), true);
    assert.equal(isValidTimeZone("not-a-zone"), false);
    assert.equal(isValidTimeZone(""), false);
    assert.equal(isValidTimeZone(undefined), false);
    assert.equal(buyerTimeZoneOf(rule({ buyerTimezone: NY }).autoBuy), NY);
    assert.equal(buyerTimeZoneOf(rule({ buyerTimezone: "not-a-zone" }).autoBuy), null);
    assert.equal(buyerTimeZoneOf(rule().autoBuy), null);
  });

  it("day boundary is the buyer's local midnight, not the server's", () => {
    // NOW is 2026-09-20T12:00:00Z — 08:00 EDT.  New York midnight that
    // day is 04:00Z; Tokyo midnight (21:00 JST at NOW) is 2026-09-19T15:00Z.
    assert.equal(dayBoundaryInTimeZone(NOW, NY), Date.UTC(2026, 8, 20, 4, 0, 0));
    assert.equal(dayBoundaryInTimeZone(NOW, "Asia/Tokyo"), Date.UTC(2026, 8, 19, 15, 0, 0));
    assert.equal(dayBoundaryInTimeZone(NOW, "UTC"), Date.UTC(2026, 8, 20, 0, 0, 0));
  });

  it("month boundary is the buyer's local month start", () => {
    assert.equal(monthBoundaryInTimeZone(NOW, NY), Date.UTC(2026, 8, 1, 4, 0, 0));
  });

  it("the spring-forward day is 23 hours in the buyer's zone", () => {
    const mar8 = dayBoundaryInTimeZone(Date.UTC(2026, 2, 8, 12), NY);
    const mar9 = dayBoundaryInTimeZone(Date.UTC(2026, 2, 9, 12), NY);
    assert.equal(mar8, Date.UTC(2026, 2, 8, 5, 0, 0));
    assert.equal(mar9, Date.UTC(2026, 2, 9, 4, 0, 0));
    assert.equal(mar9 - mar8, 23 * 3_600_000);
  });

  it("the fall-back day is 25 hours in the buyer's zone", () => {
    const nov1 = dayBoundaryInTimeZone(Date.UTC(2026, 10, 1, 12), NY);
    const nov2 = dayBoundaryInTimeZone(Date.UTC(2026, 10, 2, 12), NY);
    assert.equal(nov1, Date.UTC(2026, 10, 1, 4, 0, 0));
    assert.equal(nov2, Date.UTC(2026, 10, 2, 5, 0, 0));
    assert.equal(nov2 - nov1, 25 * 3_600_000);
  });

  it("clampAutoBuy keeps a valid buyer timezone and drops an invalid one", () => {
    assert.equal(clampAutoBuy({ buyerTimezone: NY }).buyerTimezone, NY);
    assert.equal(clampAutoBuy({ buyerTimezone: "not-a-zone" }).buyerTimezone, undefined);
    assert.equal(clampAutoBuy({}).buyerTimezone, undefined);
  });
});

describe("ledgerFromScanRuns — buyer timezone windows (DD-366 criterion 4)", () => {
  const NY = "America/New_York";
  const iso = (ms: number) => new Date(ms).toISOString();

  it("timezone edge: a run late in the buyer's evening counts in the buyer's day, not the UTC day", () => {
    // 2026-09-20T02:30:00Z is Sep 20 in UTC but 22:30 EDT on Sep 19 for
    // the buyer.  NOW is Sep 20 12:00Z (08:00 EDT), daily cap 10000.
    const runs = [
      { started_at: iso(Date.UTC(2026, 8, 20, 2, 30)), total_cents: 8000, dry_run: false },
    ];
    const utcLedger = ledgerFromScanRuns(runs, NOW, "UTC");
    assert.equal(utcLedger.spentTodayCents, 8000);
    const buyerLedger = ledgerFromScanRuns(runs, NOW, NY);
    assert.equal(buyerLedger.spentTodayCents, 0);
    assert.equal(buyerLedger.spentThisMonthCents, 8000);
    // Resolved outcomes for the same $25 row at the same instant: the
    // UTC window refuses it (8000 + 2500 > 10000 daily cap); the
    // buyer's recorded timezone accepts it.
    const refused = evaluateAutoBuy(rule(), row(), NOW, utcLedger);
    assert.equal(refused.kind, "reject");
    if (refused.kind === "reject") assert.equal(refused.reason, "daily-cap-reached");
    const accepted = evaluateAutoBuy(rule(), row(), NOW, buyerLedger);
    assert.equal(accepted.kind, "accept");
  });

  it("a run just after the buyer's midnight counts toward the buyer's today", () => {
    // 2026-09-20T05:30:00Z is 01:30 EDT on Sep 20 — the buyer's today.
    const runs = [
      { started_at: iso(Date.UTC(2026, 8, 20, 5, 30)), total_cents: 8000, dry_run: false },
    ];
    const led = ledgerFromScanRuns(runs, NOW, NY);
    assert.equal(led.spentTodayCents, 8000);
    const d = evaluateAutoBuy(rule(), row(), NOW, led);
    assert.equal(d.kind, "reject");
    if (d.kind === "reject") assert.equal(d.reason, "daily-cap-reached");
  });

  it("an invalid timezone falls back to the server-local windows", () => {
    const runs = [{ started_at: iso(NOW - 60_000), total_cents: 3000, dry_run: false }];
    const led = ledgerFromScanRuns(runs, NOW, "Mars/Olympus_Mons");
    assert.equal(led.spentTodayCents, 3000);
    assert.equal(led.dayBoundaryMs, dayBoundary(NOW));
    assert.equal(led.monthBoundaryMs, monthBoundary(NOW));
  });

  it("the reservation book seed windows follow the buyer's timezone", () => {
    const runs = [
      { started_at: iso(Date.UTC(2026, 8, 20, 2, 30)), total_cents: 8000, dry_run: false },
    ];
    const book = reservationBookFromScanRuns(runs, NOW, NY);
    assert.equal(book.reservedTodayCents, 0);
    assert.equal(book.reservedThisMonthCents, 8000);
  });
});
