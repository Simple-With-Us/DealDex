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
 *   9. An attempt whose dispatch outcome is unknown is never resolved
 *      by guessing and never re-dispatched: its reservation, budget,
 *      card slot, and listing lock stay in force across retries and
 *      restarts until an authoritative outcome reconciles it — see
 *      resolveDispatchOutcome.
 *  10. Daily / monthly cap windows are evaluated in the buyer's
 *      explicitly recorded timezone (AutoBuyConfig.buyerTimezone) when
 *      one is set, so an order near a day or month edge resolves
 *      against the buyer's calendar.  No recorded timezone keeps the
 *      server-local windows.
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
 *
 * When `timeZone` names a valid IANA zone (the buyer's recorded
 * AutoBuyConfig.buyerTimezone), the day / month windows are that zone's
 * calendar boundaries and the returned ledger carries them in
 * dayBoundaryMs / monthBoundaryMs; without one the windows stay
 * server-local, exactly as before this parameter existed.
 */
export function ledgerFromScanRuns(
  runs: ScanRunSpendRow[],
  now: number,
  timeZone?: string | null,
): AutoBuyLedger {
  const tz = timeZone && isValidTimeZone(timeZone) ? timeZone : null;
  const dayStart = tz ? dayBoundaryInTimeZone(now, tz) : defaultDayBoundary(now);
  const monthStart = tz ? monthBoundaryInTimeZone(now, tz) : defaultMonthBoundary(now);
  const ledger: AutoBuyLedger = {
    recentListingIds: new Map(),
    spentTodayCents: 0,
    spentThisMonthCents: 0,
    dayBoundaryMs: dayStart,
    monthBoundaryMs: monthStart,
  };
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

/**
 * Attempt lifecycle for one reservation.  "reserved" until a dispatch
 * outcome is recorded; "outcome-unknown" while a dispatched attempt has
 * no authoritative outcome (the hold state — see resolveDispatchOutcome);
 * "confirmed" once an authoritative outcome says the order was placed.
 * A reservation leaves the book only through an authoritative
 * "not-placed" outcome.
 */
export type AttemptState = "reserved" | "outcome-unknown" | "confirmed";

export type AutoBuyReservation = {
  listingId: string;
  ruleId: string;
  allInCents: number;
  reservedAtMs: number;
  state: AttemptState;
  /** When the attempt's outcome became unknown (epoch ms); null otherwise. */
  outcomeUnknownAtMs: number | null;
};

export type ReservationRefusal =
  | "listing-already-reserved"
  | "listing-outcome-unknown"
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
 * that lands with the Order API work — with one exception: reservations
 * in the "outcome-unknown" hold state ARE re-seeded every pass from the
 * persisted dry-run records (seedOutcomeUnknownHolds), because a listing
 * whose dispatch outcome is unknown must stay locked across restarts.
 * Day boundaries here follow the buyer's recorded timezone when one is
 * supplied, matching the spend ledger.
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
  timeZone?: string | null,
): ReservationBook {
  const ledger = ledgerFromScanRuns(runs, now, timeZone);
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
  const existing = book.reservations.get(listingId);
  if (existing?.state === "outcome-unknown")
    return { kind: "refused", reason: "listing-outcome-unknown", listingId };
  if (existing)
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
    state: "reserved",
    outcomeUnknownAtMs: null,
  };
  book.reservations.set(listingId, reservation);
  book.reservedTodayCents += allInCents;
  book.reservedThisMonthCents += allInCents;
  book.cardClaimedByRuleId = rule.id;
  return { kind: "reserved", reservation };
}

/** What a dispatch attempt authoritatively did, or "unknown" when it did not say. */
export type DispatchOutcome = "placed" | "not-placed" | "unknown";

export type AttemptResolution =
  | { kind: "held"; listingId: string; reason: "outcome-unknown" }
  | { kind: "confirmed"; listingId: string }
  | { kind: "released"; listingId: string }
  | { kind: "no-reservation"; listingId: string };

/**
 * The deterministic unknown-outcome rule (phase-2 criterion 3).
 *
 * A dispatched attempt whose outcome is unknown resolves to HELD, by
 * rule, never by a manual check and never by guessing: the reservation,
 * its budget, the card slot, and the listing lock all stay in force, and
 * the listing is never automatically dispatched a second time
 * (tryReserve refuses it with "listing-outcome-unknown" for as long as
 * the hold stands, in this pass and in every later pass that re-seeds
 * the hold).  Only an authoritative outcome moves a held attempt:
 * "placed" confirms it (the spend stands; the listing stays locked as
 * purchased), and "not-placed" is the single transition that releases
 * the reservation — its cents come back out of the shared totals and
 * the card slot is freed when this reservation's rule held it.
 * Recording "unknown" over an already-held attempt changes nothing but
 * the hold timestamp: no evidence, no movement.  An outcome recorded
 * for a listing with no reservation is a deterministic no-op.
 *
 * Pure bookkeeping — no IO.  The caller supplies the outcome; in the
 * dry-run-only runner no dispatch happens, so this layer is exercised
 * through the same persisted records a future dispatch will write.
 */
export function resolveDispatchOutcome(
  book: ReservationBook,
  input: { listingId: string; outcome: DispatchOutcome; now: number; timeZone?: string | null },
): AttemptResolution {
  const { listingId, outcome, now } = input;
  const existing = book.reservations.get(listingId);
  if (!existing) return { kind: "no-reservation", listingId };
  if (outcome === "unknown") {
    existing.state = "outcome-unknown";
    existing.outcomeUnknownAtMs = now;
    return { kind: "held", listingId, reason: "outcome-unknown" };
  }
  if (outcome === "placed") {
    existing.state = "confirmed";
    existing.outcomeUnknownAtMs = null;
    return { kind: "confirmed", listingId };
  }
  // Release mirrors the seeding accounting exactly: a reservation's
  // cents come back out of a window total only when the reservation
  // falls inside that window (a hold seeded from a prior day never had
  // its cents in today's total, so releasing it must not subtract them).
  const tz = input.timeZone && isValidTimeZone(input.timeZone) ? input.timeZone : null;
  const dayStart = tz ? dayBoundaryInTimeZone(now, tz) : defaultDayBoundary(now);
  const monthStart = tz ? monthBoundaryInTimeZone(now, tz) : defaultMonthBoundary(now);
  book.reservations.delete(listingId);
  if (existing.reservedAtMs >= monthStart) book.reservedThisMonthCents -= existing.allInCents;
  if (existing.reservedAtMs >= dayStart) {
    book.reservedTodayCents -= existing.allInCents;
    if (book.cardClaimedByRuleId === existing.ruleId) book.cardClaimedByRuleId = null;
  }
  return { kind: "released", listingId };
}

/**
 * Re-seed outcome-unknown holds into a fresh book so the listing lock
 * (and the not-yet-reconciled money) survives retries and restarts.
 *
 * A hold's cents count into the shared totals only for the windows the
 * reservation itself falls in — a hold placed yesterday keeps its
 * listing locked today but does not consume today's budget or card
 * slot; reconciliation, not the calendar, is what releases it.  A hold
 * placed today also re-claims the card slot when it is still free.
 * Holds already present in the book are left untouched, and holds are
 * applied oldest first so the card-slot claim is deterministic.
 * Boundaries follow the buyer's recorded timezone when one is supplied.
 */
export function seedOutcomeUnknownHolds(
  book: ReservationBook,
  holds: AutoBuyReservation[],
  now: number,
  timeZone?: string | null,
): void {
  const tz = timeZone && isValidTimeZone(timeZone) ? timeZone : null;
  const dayStart = tz ? dayBoundaryInTimeZone(now, tz) : defaultDayBoundary(now);
  const monthStart = tz ? monthBoundaryInTimeZone(now, tz) : defaultMonthBoundary(now);
  const ordered = [...holds].sort((a, b) => a.reservedAtMs - b.reservedAtMs);
  for (const hold of ordered) {
    if (hold.state !== "outcome-unknown") continue;
    if (book.reservations.has(hold.listingId)) continue;
    book.reservations.set(hold.listingId, { ...hold });
    if (hold.reservedAtMs >= monthStart) book.reservedThisMonthCents += hold.allInCents;
    if (hold.reservedAtMs >= dayStart) {
      book.reservedTodayCents += hold.allInCents;
      if (book.cardClaimedByRuleId == null) book.cardClaimedByRuleId = hold.ruleId;
    }
  }
}

/**
 * Extract outcome-unknown holds from persisted per-rule dry-run records
 * (the runner's `alert_runs.per_rule` shape) for one buyer's rules.
 *
 * The persisted JSON is untrusted input: anything that is not a
 * well-formed reservation record in the "outcome-unknown" state, or
 * that belongs to a rule outside `ruleIds`, is ignored rather than
 * trusted.  This is the read half of the hold's persistence — the
 * runner writes each tick's reservations (state included) into its
 * per-rule record, and the next tick rebuilds the locks from them.
 */
export function outcomeUnknownHoldsFromPerRule(
  perRule: unknown,
  ruleIds: ReadonlySet<string>,
): AutoBuyReservation[] {
  if (!Array.isArray(perRule)) return [];
  const holds: AutoBuyReservation[] = [];
  const seen = new Set<string>();
  const take = (raw: unknown, stateImplied: boolean) => {
    if (!raw || typeof raw !== "object") return;
    const r = raw as Record<string, unknown>;
    if (!stateImplied && r.state !== "outcome-unknown") return;
    if (stateImplied && r.resolution !== "held") return;
    if (typeof r.listingId !== "string" || !r.listingId) return;
    if (typeof r.ruleId !== "string" || !ruleIds.has(r.ruleId)) return;
    if (typeof r.allInCents !== "number" || !Number.isFinite(r.allInCents) || r.allInCents <= 0)
      return;
    if (typeof r.reservedAtMs !== "number" || !Number.isFinite(r.reservedAtMs)) return;
    if (seen.has(r.listingId)) return;
    seen.add(r.listingId);
    holds.push({
      listingId: r.listingId,
      ruleId: r.ruleId,
      allInCents: Math.round(r.allInCents),
      reservedAtMs: r.reservedAtMs,
      state: "outcome-unknown",
      outcomeUnknownAtMs:
        typeof r.outcomeUnknownAtMs === "number" && Number.isFinite(r.outcomeUnknownAtMs)
          ? r.outcomeUnknownAtMs
          : null,
    });
  };
  for (const entry of perRule) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    // Two persisted shapes carry a hold: the tick that created it records
    // it among its reservations with state "outcome-unknown"; every
    // later tick that re-seeds it records it under outcomeUnknownHolds
    // with resolution "held".  Both rebuild the same lock.
    if (Array.isArray(e.reservations)) for (const raw of e.reservations) take(raw, false);
    if (Array.isArray(e.outcomeUnknownHolds))
      for (const raw of e.outcomeUnknownHolds) take(raw, true);
  }
  return holds;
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

/** True when `value` is a string Intl accepts as an IANA timezone name. */
export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * The buyer's explicitly recorded timezone when it is a valid IANA
 * name, else null — null means every window in this module stays
 * server-local, the behavior before the field existed.  A stored value
 * that is not a valid zone is ignored rather than trusted, so a corrupt
 * config can never crash a tick or silently shift a cap window.
 */
export function buyerTimeZoneOf(cfg: AutoBuyConfig): string | null {
  return isValidTimeZone(cfg.buyerTimezone) ? cfg.buyerTimezone : null;
}

type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function zonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (wall clock minus UTC). */
function timeZoneOffsetMs(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Epoch ms of local midnight (00:00) on a calendar date in `timeZone`.
 * The offset is resolved twice: the offset at the UTC-midnight guess
 * can differ from the offset at local midnight on a DST transition
 * day, and the second pass lands on the instant whose wall reading is
 * the requested date at 00:00.
 */
function zonedMidnightUtcMs(year: number, month: number, day: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const first = guess - timeZoneOffsetMs(guess, timeZone);
  return guess - timeZoneOffsetMs(first, timeZone);
}

/** Start of the calendar day containing `now` in `timeZone` (epoch ms). */
export function dayBoundaryInTimeZone(now: number, timeZone: string): number {
  const p = zonedParts(now, timeZone);
  return zonedMidnightUtcMs(p.year, p.month, p.day, timeZone);
}

/** Start of the calendar month containing `now` in `timeZone` (epoch ms). */
export function monthBoundaryInTimeZone(now: number, timeZone: string): number {
  const p = zonedParts(now, timeZone);
  return zonedMidnightUtcMs(p.year, p.month, 1, timeZone);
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
    // The buyer's recorded timezone survives clamping only when it is a
    // valid IANA name; anything else is dropped to the server-local
    // default rather than trusted.
    ...(isValidTimeZone(cfg.buyerTimezone) ? { buyerTimezone: cfg.buyerTimezone } : {}),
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