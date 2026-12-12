/**
 * Auto-buy decision engine.
 *
 * Owner direction 2026-09-20: a saved filter (AlertRule) can authorize the
 * server to attempt a Buy It Now purchase on eBay within user-defined caps.
 *
 * Today (PR #2 of this initiative) this module runs in DRY-RUN mode
 * everywhere; the actual eBay Order API call lands in PR #2b once an
 * order-write scope has been granted to the Browse app.  The same shape
 * runs in either mode, so flipping `dryRun` off is a one-line change for
 * an authorized user.
 *
 * Hard guardrails:
 *   1. Never auto-buy when `autoBuy.enabled` is false.
 *   2. Never auto-buy outside `autoBuy.marketplace` (only eBay for now).
 *   3. Never auto-buy when the all-in price (price + shipping) exceeds
 *      `autoBuy.maxPriceCents` (cents, not dollars — matches the rest of
 *      the autoBuy schema).
 *   4. Never auto-buy when the spread is below `autoBuy.minSpread`.
 *   5. Never auto-buy when the same listing id was purchased within
 *      `autoBuy.coolHours` (idempotency).
 *   6. Never auto-buy when the per-day / per-month total spend would
 *      exceed the cap.
 *   7. Never dispatch on a preview price alone: the final all-in quote
 *      (eBay checkout `pricingSummary.total`) must bind against the cap
 *      at dispatch time — see bindFinalQuote.  A final total above the
 *      cap, or a missing / changed / unbindable final quote, refuses.
 *   8. One card per buyer account per day across all of the buyer's
 *      filters (Jet's recorded phase-2 default), claimed atomically in
 *      the dry-run evaluation through a shared reservation book — see
 *      tryReserve.  Two filters in the same run cannot both claim the
 *      card slot or spend the same remaining daily / monthly budget.
 *
 * Every accept/reject decision returns a `reason` so the dry-run preview
 * is auditable: the user sees WHY each row was kept or skipped.
 */
import type { ScoredListing } from "@/lib/marketplaces/types";
import type { AlertRule, AutoBuyConfig } from "@/lib/alerts/types";

export type AutoBuyDecision =
  | { kind: "accept"; reason: "ok"; row: ScoredListing; allInCents: number }
  | { kind: "reject"; reason: AutoBuyRejectReason; row: ScoredListing; allInCents: number | null };

export type AutoBuyRejectReason =
  | "disabled"
  | "marketplace-not-supported"
  | "marketplace-not-in-rule"
  | "no-appraisal"
  | "no-spread"
  | "spread-too-low"
  | "no-price"
  | "all-in-too-high"
  | "verdict-not-in-rule"
  | "condition-not-in-rule"
  | "cooldown"
  | "daily-cap-reached"
  | "monthly-cap-reached";

export type AutoBuyLedger = {
  /** Listing ids that have already been purchased, with the purchase timestamp in epoch ms. */
  recentListingIds: Map<string, number>;
  /** Total spend so far today (cents). */
  spentTodayCents: number;
  /** Total spend so far this month (cents). */
  spentThisMonthCents: number;
  /** Optional day reset boundary (epoch ms). Defaults to "today" at 00:00 local. */
  dayBoundaryMs?: number;
  /** Optional month reset boundary (epoch ms). Defaults to "this month" at 00:00 local on the 1st. */
  monthBoundaryMs?: number;
};

/** Pure decision — no IO.  Caller passes the ledger so the test suite can drive it. */
export function evaluateAutoBuy(
  rule: AlertRule,
  row: ScoredListing,
  now: number,
  ledger: AutoBuyLedger,
): AutoBuyDecision {
  const cfg = rule.autoBuy;
  const allInCents = allInCentsOf(row);
  if (!cfg.enabled) return reject(row, allInCents, "disabled");
  if (cfg.marketplace !== "ebay") return reject(row, allInCents, "marketplace-not-supported");
  if (!rule.marketplaces.includes("ebay")) return reject(row, allInCents, "marketplace-not-in-rule");
  if (!rule.marketplaces.includes(row.listing.marketplace))
    return reject(row, allInCents, "marketplace-not-in-rule");

  if (!row.appraisal) return reject(row, allInCents, "no-appraisal");

  const verdict = row.appraisal.verdict;
  if (rule.verdicts.length && (verdict == null || !rule.verdicts.includes(verdict)))
    return reject(row, allInCents, "verdict-not-in-rule");
  if (rule.condition === "raw" && row.parsed.grade !== "raw")
    return reject(row, allInCents, "condition-not-in-rule");
  if (rule.condition === "graded" && row.parsed.grade === "raw")
    return reject(row, allInCents, "condition-not-in-rule");

  const spread = row.appraisal.spread;
  if (spread == null) return reject(row, allInCents, "no-spread");
  if (spread < cfg.minSpread) return reject(row, allInCents, "spread-too-low");

  if (allInCents == null) return reject(row, allInCents, "no-price");
  if (allInCents > cfg.maxPriceCents) return reject(row, allInCents, "all-in-too-high");

  const dayBoundary = ledger.dayBoundaryMs ?? defaultDayBoundary(now);
  const monthBoundary = ledger.monthBoundaryMs ?? defaultMonthBoundary(now);
  void dayBoundary; // boundaries are not used in the decision yet but documented for future cap rollups
  void monthBoundary;
  if (ledger.spentTodayCents + allInCents > cfg.maxDailyCents)
    return reject(row, allInCents, "daily-cap-reached");
  if (ledger.spentThisMonthCents + allInCents > cfg.maxMonthlyCents)
    return reject(row, allInCents, "monthly-cap-reached");

  const recentAt = ledger.recentListingIds.get(row.listing.id);
  if (recentAt && now - recentAt < cfg.coolHours * 3_600_000)
    return reject(row, allInCents, "cooldown");

  return { kind: "accept", reason: "ok", row, allInCents };
}

/** Minimal shape of a persisted scan run needed to rebuild spend totals. */
export type ScanRunSpendRow = {
  started_at: string;
  total_cents: number;
  dry_run: boolean;
};

/**
 * Rebuild the spend ledger from persisted scan runs.
 *
 * The scan-runner ticks once a minute, so a ledger that starts at zero on
 * every tick would enforce the daily / monthly caps per tick instead of
 * per day / per month — the guardrail in the header above ("never spend
 * more than the user-configured per-day limit") only holds if prior runs
 * count.  Only non-dry-run runs are spend: a dry-run run bought nothing,
 * so counting its accepted total would block a first real purchase after
 * a day of previews.  Rows with an unparseable start time or a negative
 * total are ignored rather than trusted.
 *
 * `recentListingIds` stays empty: scan_runs does not record which listing
 * ids a run accepted, so the per-listing cooldown cannot be rebuilt from
 * scan history.  It is enforced within a tick by applyAutoBuy and across
 * ticks by the runner's per-rule coolHours gate; rebuilding it per listing
 * needs an attempts table, which lands with the Order API work.
 */
export function ledgerFromScanRuns(runs: ScanRunSpendRow[], now: number): AutoBuyLedger {
  const ledger: AutoBuyLedger = {
    recentListingIds: new Map(),
    spentTodayCents: 0,
    spentThisMonthCents: 0,
  };
  const dayStart = defaultDayBoundary(now);
  const monthStart = defaultMonthBoundary(now);
  for (const run of runs) {
    if (run.dry_run) continue;
    const total = Number(run.total_cents);
    if (!Number.isFinite(total) || total <= 0) continue;
    const startedAt = Date.parse(run.started_at);
    if (!Number.isFinite(startedAt)) continue;
    if (startedAt >= monthStart) ledger.spentThisMonthCents += total;
    if (startedAt >= dayStart) ledger.spentTodayCents += total;
  }
  return ledger;
}

/** Mutates the ledger with an accepted decision so back-to-back evals stay honest. */
export function applyAutoBuy(decision: AutoBuyDecision, ledger: AutoBuyLedger, now: number): void {
  if (decision.kind !== "accept") return;
  ledger.recentListingIds.set(decision.row.listing.id, now);
  ledger.spentTodayCents += decision.allInCents;
  ledger.spentThisMonthCents += decision.allInCents;
}

export type FinalQuoteRefusal =
  | "final-quote-missing"
  | "final-quote-over-cap"
  | "final-quote-changed";

export type FinalQuoteBinding =
  | { kind: "bound"; previewAllInCents: number; finalTotalCents: number; capCents: number }
  | {
      kind: "refused";
      reason: FinalQuoteRefusal;
      previewAllInCents: number;
      finalTotalCents: number | null;
      capCents: number;
    };

/**
 * Bind the final all-in quote against the buyer's cap (phase-2 criterion 1).
 *
 * The scan-time preview prices a row from the listing (price + shipping),
 * but eBay's checkout session is authoritative: its `pricingSummary.total`
 * is the amount that would actually be charged.  This pure check is the
 * last decision-layer gate before any (future) dispatch: the dispatch may
 * proceed only when the final total is present, unchanged from the
 * preview the caps were evaluated against, and within the cap.  Every
 * other outcome fails closed:
 *
 *   - final total missing, non-finite, or non-positive → "final-quote-missing"
 *     (a zero or negative total is unbindable, not a bargain);
 *   - final total above the cap → "final-quote-over-cap" (the $94 preview
 *     with a $101 final total against a $100 cap refuses here);
 *   - final total different from the preview all-in → "final-quote-changed"
 *     (the buyer authorized the previewed amount, not a repriced one).
 *
 * Pure — no IO.  The caller reads the final total from the checkout
 * session (see finalTotalCentsFromPricingSummary) and passes it in.
 */
export function bindFinalQuote(input: {
  previewAllInCents: number;
  finalTotalCents: number | null | undefined;
  capCents: number;
}): FinalQuoteBinding {
  const { previewAllInCents, capCents } = input;
  const raw = input.finalTotalCents;
  const finalTotalCents =
    typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : null;
  if (finalTotalCents == null || finalTotalCents <= 0)
    return {
      kind: "refused",
      reason: "final-quote-missing",
      previewAllInCents,
      finalTotalCents,
      capCents,
    };
  if (finalTotalCents > capCents)
    return {
      kind: "refused",
      reason: "final-quote-over-cap",
      previewAllInCents,
      finalTotalCents,
      capCents,
    };
  if (finalTotalCents !== previewAllInCents)
    return {
      kind: "refused",
      reason: "final-quote-changed",
      previewAllInCents,
      finalTotalCents,
      capCents,
    };
  return { kind: "bound", previewAllInCents, finalTotalCents, capCents };
}

/**
 * Read the final all-in total (cents) out of an eBay checkout
 * `pricingSummary` object.  The Buy APIs model `total` as a Money object
 * (`{ value: "101.00", currency: "USD" }`); a bare string / number total
 * is also accepted.  Returns null when the total is absent or unparseable
 * so bindFinalQuote fails closed on it.
 */
export function finalTotalCentsFromPricingSummary(summary: unknown): number | null {
  if (!summary || typeof summary !== "object" || !("total" in summary)) return null;
  const total: unknown = summary.total;
  let value: unknown = total;
  if (total && typeof total === "object" && "value" in total) value = total.value;
  const dollars =
    typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  if (!Number.isFinite(dollars) || dollars <= 0) return null;
  return Math.round(dollars * 100);
}

export type AutoBuyReservation = {
  listingId: string;
  ruleId: string;
  allInCents: number;
  reservedAtMs: number;
};

export type ReservationRefusal =
  | "listing-already-reserved"
  | "card-slot-claimed"
  | "daily-cap-reached"
  | "monthly-cap-reached";

export type ReservationAttempt =
  | { kind: "reserved"; reservation: AutoBuyReservation }
  | { kind: "refused"; reason: ReservationRefusal; listingId: string };

/**
 * One buyer's reservations for a single runner evaluation pass, shared
 * across every filter (rule) the pass evaluates for that buyer.
 *
 * This is the decision-layer half of phase-2 criterion 2 (atomic
 * reservation across contenders).  The per-rule ledger in evaluateAutoBuy
 * is hydrated per rule_id, so two overlapping saved filters for the same
 * buyer each saw a separate ledger and neither saw the other's accepts.
 * A shared book closes that gap inside a run: the first accepted
 * candidate reserves its amount against the shared daily / monthly
 * totals AND claims the buyer's single card slot for the day — Jet's
 * recorded default (criterion 5) is one card per buyer account per day
 * across filters, not one per filter.
 *
 * The book is in-memory for one pass only, seeded at pass start from the
 * buyer's persisted spend across all of their rules
 * (reservationBookFromScanRuns).  Persisting the reservations themselves
 * so a claim survives across ticks and restarts needs the attempts table
 * that lands with the Order API work; day boundaries here follow the
 * same server-local default as the spend ledger (an explicit buyer
 * timezone is a recorded phase-2 remainder, not applied in this layer).
 */
export type ReservationBook = {
  /** Reservations made in this pass, keyed by listing id. */
  reservations: Map<string, AutoBuyReservation>;
  /** Cents reserved so far today in this pass (seedable with today's earlier reservations). */
  reservedTodayCents: number;
  /** Cents reserved so far this month in this pass. */
  reservedThisMonthCents: number;
  /** Rule id that claimed today's single card slot, or null while the slot is free. */
  cardClaimedByRuleId: string | null;
};

export function createReservationBook(
  seed: {
    reservedTodayCents?: number;
    reservedThisMonthCents?: number;
    cardClaimedByRuleId?: string | null;
  } = {},
): ReservationBook {
  return {
    reservations: new Map(),
    reservedTodayCents: seed.reservedTodayCents ?? 0,
    reservedThisMonthCents: seed.reservedThisMonthCents ?? 0,
    cardClaimedByRuleId: seed.cardClaimedByRuleId ?? null,
  };
}

/**
 * Seed a buyer's reservation book from the buyer's persisted scan runs
 * across ALL of their rules (not one rule's runs), reusing the spend
 * semantics of ledgerFromScanRuns: only non-dry-run runs count.  Without
 * this seed the shared book would start each tick at zero and a buyer
 * who already spent against the daily / monthly caps through one filter
 * could reserve again through another — the budgets the reservation
 * covers are the buyer's remaining budgets, not per-filter ones.  The
 * card slot is deliberately NOT seeded from spend: scan_runs records
 * accepted totals, not card claims, and in the dry-run-only runner a
 * non-dry-run evaluation record is not a purchase, so treating it as a
 * claimed card would refuse every later candidate on a claim that never
 * happened.  The slot is claimed by reservations in the pass itself.
 */
export function reservationBookFromScanRuns(
  runs: ScanRunSpendRow[],
  now: number,
): ReservationBook {
  const ledger = ledgerFromScanRuns(runs, now);
  return createReservationBook({
    reservedTodayCents: ledger.spentTodayCents,
    reservedThisMonthCents: ledger.spentThisMonthCents,
  });
}

/**
 * Atomically claim a reservation in the shared book for an accepted
 * candidate.  Pure bookkeeping — no IO; the check-and-claim is a single
 * synchronous step, so two contenders evaluated back to back in the same
 * pass cannot both win the card slot or spend the same remaining budget.
 * The card slot is checked before the budgets: it is the scarcest shared
 * resource (exactly one per buyer per day), so once any filter has
 * claimed it, every later candidate for that buyer refuses with
 * "card-slot-claimed" regardless of its own filter's caps.
 */
export function tryReserve(
  book: ReservationBook,
  input: { rule: AlertRule; listingId: string; allInCents: number; now: number },
): ReservationAttempt {
  const { rule, listingId, allInCents, now } = input;
  if (book.reservations.has(listingId))
    return { kind: "refused", reason: "listing-already-reserved", listingId };
  if (book.cardClaimedByRuleId != null)
    return { kind: "refused", reason: "card-slot-claimed", listingId };
  if (book.reservedTodayCents + allInCents > rule.autoBuy.maxDailyCents)
    return { kind: "refused", reason: "daily-cap-reached", listingId };
  if (book.reservedThisMonthCents + allInCents > rule.autoBuy.maxMonthlyCents)
    return { kind: "refused", reason: "monthly-cap-reached", listingId };
  const reservation: AutoBuyReservation = {
    listingId,
    ruleId: rule.id,
    allInCents,
    reservedAtMs: now,
  };
  book.reservations.set(listingId, reservation);
  book.reservedTodayCents += allInCents;
  book.reservedThisMonthCents += allInCents;
  book.cardClaimedByRuleId = rule.id;
  return { kind: "reserved", reservation };
}

/** Convenience: run the decision loop over a scored set and return accepted rows. */
export function previewAutoBuy(
  rule: AlertRule,
  rows: ScoredListing[],
  now: number,
  ledger: AutoBuyLedger = {
    recentListingIds: new Map(),
    spentTodayCents: 0,
    spentThisMonthCents: 0,
  },
): { accepted: ScoredListing[]; rejected: Array<{ row: ScoredListing; reason: AutoBuyRejectReason; allInCents: number | null }> } {
  const accepted: ScoredListing[] = [];
  const rejected: Array<{ row: ScoredListing; reason: AutoBuyRejectReason; allInCents: number | null }> = [];
  for (const row of rows) {
    const d = evaluateAutoBuy(rule, row, now, ledger);
    if (d.kind === "accept") {
      accepted.push(row);
      applyAutoBuy(d, ledger, now);
    } else {
      rejected.push({ row: d.row, reason: d.reason, allInCents: d.allInCents });
    }
  }
  return { accepted, rejected };
}

function reject(row: ScoredListing, allInCents: number | null, reason: AutoBuyRejectReason): AutoBuyDecision {
  return { kind: "reject", reason, row, allInCents };
}

function allInCentsOf(row: ScoredListing): number | null {
  const price = row.listing.price;
  if (price == null) return null;
  return Math.round((price + row.listing.shipping) * 100);
}

function defaultDayBoundary(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function defaultMonthBoundary(now: number): number {
  const d = new Date(now);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Today / month reset helpers — exported so the server can hydrate the ledger
 * from the auto-buy orders table without re-deriving math.
 */
export function dayBoundary(now: number): number {
  return defaultDayBoundary(now);
}
export function monthBoundary(now: number): number {
  return defaultMonthBoundary(now);
}
export const AUTO_BUY_COOL_HOURS_MIN = 0;
export const AUTO_BUY_COOL_HOURS_MAX = 24 * 30;
export const AUTO_BUY_PRICE_CENTS_MIN = 100;
export const AUTO_BUY_PRICE_CENTS_MAX = 1_000_000;

/** Clamp a user-supplied AutoBuyConfig to safe ranges. */
export function clampAutoBuy(input: Partial<AutoBuyConfig>): AutoBuyConfig {
  const cfg = input ?? {};
  return {
    enabled: Boolean(cfg.enabled),
    dryRun: cfg.dryRun !== false,
    maxPriceCents: clampInt(cfg.maxPriceCents, 100, 1_000_000, 5000),
    minSpread: clampNum(cfg.minSpread, 0, 1, 0.18),
    maxMonthlyCents: clampInt(cfg.maxMonthlyCents, 0, 10_000_000, 50000),
    maxDailyCents: clampInt(cfg.maxDailyCents, 0, 1_000_000, 10000),
    coolHours: clampInt(cfg.coolHours, 0, 24 * 30, 24),
    marketplace: "ebay",
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}