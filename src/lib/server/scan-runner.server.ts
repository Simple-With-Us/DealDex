/**
 * Server-side scan runner.
 *
 * Owner direction 2026-09-20: the user wants auto-buy to fire before
 * someone else snags the steal, and the user can't have the app open
 * 24/7.  The runner is a thin server-side cron over Market.scan +
 * auto-buy that fires once per enabled rule.
 *
 * Today (PR #5): the runner reads alert_rules from the server-side
 * table, runs Market.scan, persists a scan_runs row, and runs the
 * auto-buy decision engine in DRY-RUN mode (no orders).  Flipping
 * dry-run off requires an explicit user confirmation AND an eBay
 * order-write scope to be granted to the Browse app.
 *
 * The `.server.ts` name is the client boundary TanStack Start already
 * enforces for files named *.server.*. A browser import of this module is
 * rejected at build time.
 *
 * Cadence: the .github/workflows/scan-runner.yml workflow hits the
 * endpoint once per minute; the endpoint itself decides which rules to
 * run this tick based on the rule's `coolHours` and the last scan_run
 * row.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { scanAndScore } from "@/lib/marketplaces/scan";
import { type AlertRule, type AutoBuyConfig } from "@/lib/alerts/types";
import { listingMatchesRule } from "@/lib/alerts/match";
import type { ScanSource } from "@/lib/marketplaces/types";
import {
  bindFinalQuote,
  buyerTimeZoneOf,
  evaluateAutoBuy,
  ledgerFromScanRuns,
  monthBoundary,
  monthBoundaryInTimeZone,
  outcomeUnknownHoldsFromPerRule,
  reservationBookFromScanRuns,
  seedOutcomeUnknownHolds,
  tryReserve,
  type AttemptState,
  type FinalQuoteRefusal,
  type ReservationBook,
  type ReservationRefusal,
} from "./auto-buy";
import {
  loadAlertRules,
  persistAlertRun,
  persistScanRun,
  listAlertRunsSince,
  listScanRunsSince,
  listUserScanRunsSince,
  type AlertRuleRow,
} from "./alert-rules-store";
import { SCAN_SPAN, withScanSpan } from "@/lib/observability/sentry-server";
import { loadRunUserCredentials } from "./user-settings-store";
import { fetchUserDeskKeys } from "./desk-keys.server";
import {
  getBooleanSetting,
  getNumberSetting,
  initAppSettings,
  serverAutoBuyDefaults,
} from "./app-settings";

/**
 * Max alert-rule rows evaluated per runner tick.  Tunable without a deploy
 * via the SCAN_MAX_ROWS_PER_RUN knob (Infisical).  Default 50.
 */
function maxRowsPerRun(): number {
  return getNumberSetting("SCAN_MAX_ROWS_PER_RUN", 50);
}

export type RunnerInput = {
  /** When false, the runner only re-evaluates rows already on the scan_run record. */
  forceScan?: boolean;
  /** Optional cursor: only run rules whose last run is older than this. */
  cursorMs?: number;
  /** Audit label stored on `alert_runs.source` (cron workflow vs manual dispatch). */
  source?: string;
};

const RunnerInputSchema = z
  .object({
    forceScan: z.boolean().optional(),
    cursorMs: z.number().int().nonnegative().finite().optional(),
    source: z.string().trim().min(1).optional(),
  })
  .strict();

/**
 * HTTP body for POST /api/alerts/run. The cron sends an empty `data` object,
 * which is ignored. Any other unknown field is rejected.
 */
export const RunnerRequestSchema = z
  .object({
    forceScan: z.boolean().optional(),
    cursorMs: z.number().int().nonnegative().finite().optional(),
    source: z.string().trim().optional(),
    data: z.looseObject({}).optional(),
  })
  .strict();

/** Runtime check for the cron route. Invalid bodies throw HTTP 400. */
export function parseRunnerRequest(input: unknown): RunnerInput {
  const parsed = RunnerRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new Response("Invalid payload", { status: 400 });
  }
  return parseRunnerInput({
    forceScan: parsed.data.forceScan,
    cursorMs: parsed.data.cursorMs,
    source: parsed.data.source || undefined,
  });
}

/** Runtime check for the server function. Invalid bodies throw HTTP 400. */
export function parseRunnerInput(input: unknown): RunnerInput {
  const parsed = RunnerInputSchema.safeParse(input === undefined ? {} : input);
  if (!parsed.success) {
    throw new Response("Invalid payload", { status: 400 });
  }
  return {
    forceScan: parsed.data.forceScan ?? false,
    cursorMs: parsed.data.cursorMs ?? 0,
    source: parsed.data.source ?? "cron",
  };
}

function normalizeRunnerInput(input: RunnerInput = {}): RunnerInput {
  return {
    forceScan: Boolean(input.forceScan),
    cursorMs: typeof input.cursorMs === "number" ? input.cursorMs : 0,
    source: typeof input.source === "string" && input.source.trim() ? input.source.trim() : "cron",
  };
}

/** Dry-run record of the final-quote binding for one accepted candidate. */
export type RunnerQuoteBinding = {
  listingId: string;
  status: "bound" | "refused";
  reason: FinalQuoteRefusal | null;
  previewAllInCents: number;
  finalTotalCents: number | null;
  capCents: number;
};

/** Dry-run record of one cross-filter reservation made in this tick. */
export type RunnerReservation = {
  listingId: string;
  ruleId: string;
  allInCents: number;
  state?: AttemptState;
  reservedAtMs?: number;
  outcomeUnknownAtMs?: number | null;
};

/** Dry-run record of one reservation refusal in this tick. */
export type RunnerReservationRefusal = {
  listingId: string;
  reason: ReservationRefusal;
};

/**
 * Record of one outcome-unknown hold carried into this tick from the
 * persisted dry-run records.  The resolved outcome is always "held"
 * (DD-366 criterion 3): the listing stays locked, its reservation and
 * budget stay in force, and it is never re-dispatched — only an
 * authoritative outcome reconciles it.
 */
export type RunnerOutcomeUnknownHold = {
  listingId: string;
  ruleId: string;
  allInCents: number;
  reservedAtMs: number;
  outcomeUnknownAtMs: number | null;
  resolution: "held";
};

export type ScanRunnerOutput = {
  ran: number;
  skipped: number;
  dryRunOnly: boolean;
  perRule: Array<{
    ruleId: string;
    accepted: number;
    rejected: number;
    totalCents: number;
    error?: string;
    quoteBindings?: RunnerQuoteBinding[];
    reservations?: RunnerReservation[];
    reservationRefusals?: RunnerReservationRefusal[];
    outcomeUnknownHolds?: RunnerOutcomeUnknownHold[];
  }>;
};

function rowToAlertRule(row: AlertRuleRow): AlertRule {
  const marketplaces = row.marketplaces.filter(
    (m): m is "ebay" | "mercari" => m === "ebay" || m === "mercari",
  );
  const verdicts = row.verdicts.filter(
    (v): v is AlertRule["verdicts"][number] =>
      v === "steal" || v === "good" || v === "fair" || v === "pass",
  );
  const ab = row.auto_buy as Partial<AlertRule["autoBuy"]> | null;
  // Server-side rule defaults come from the Infisical-tunable knobs
  // (AUTO_BUY_DEFAULT_*); the client keeps its own DEFAULT_AUTO_BUY copy.
  const autoBuyDefaults: AutoBuyConfig = {
    enabled: false,
    dryRun: true,
    marketplace: "ebay",
    ...serverAutoBuyDefaults(),
  };
  const autoBuy: AutoBuyConfig = ab
    ? { ...autoBuyDefaults, ...ab, marketplace: "ebay" }
    : { ...autoBuyDefaults };
  // The buyer's recorded timezone drives the cap windows only when it is
  // a valid IANA name; a corrupt stored value is dropped here so it can
  // never shift a window or crash a tick (buyerTimeZoneOf is the check).
  const buyerTz = buyerTimeZoneOf(autoBuy);
  if (buyerTz) autoBuy.buyerTimezone = buyerTz;
  else delete autoBuy.buyerTimezone;
  return {
    id: row.id,
    enabled: row.enabled,
    name: row.name,
    keyword: row.keyword,
    marketplaces: marketplaces.length ? marketplaces : ["ebay"],
    verdicts,
    minSpread: row.min_spread,
    maxPrice: row.max_price,
    condition: row.condition === "raw" || row.condition === "graded" ? row.condition : "any",
    channels: {
      native: Boolean(row.channels.native),
      email: Boolean(row.channels.email),
      sms: Boolean(row.channels.sms),
      pushover: Boolean(row.channels.pushover),
    },
    email: row.email,
    phone: row.phone,
    pushoverUser: row.pushover_user,
    pushoverToken: row.pushover_token,
    autoBuy,
  };
}

/**
 * Core scan-runner tick.  Used by the bearer-gated cron route (no session) and
 * by the authenticated server function wrapper below.
 */
export async function runScanRunnerTick(data: RunnerInput = {}): Promise<ScanRunnerOutput> {
  const input = normalizeRunnerInput(data);
  const tickStartedAt = Date.now();
  const alertRunId = `alert-run-${tickStartedAt}`;
  const dryRunOnly = true;

  return withScanSpan(SCAN_SPAN.runner, async (span) => {
    const perRule: ScanRunnerOutput["perRule"] = [];
    let ran = 0;
    let skipped = 0;
    let tickError: string | null = null;
    let output: ScanRunnerOutput = { ran: 0, skipped: 0, dryRunOnly, perRule };

    if (span) {
      span.setAttribute("scan.runner.source", input.source ?? "cron");
    }

    try {
      await initAppSettings();
      const rules = await loadAlertRules();
      const cursorMs = input.cursorMs || 0;
      // One reservation book per buyer for the whole tick, shared across
      // that buyer's filters: the first accepted candidate reserves its
      // amount and claims the buyer's single card slot for the day, so
      // overlapping filters cannot both claim the same card against the
      // daily cap.  In-memory for this tick only — persisting the claim
      // across ticks lands with the Order API attempts table.  The one
      // cross-tick exception is the outcome-unknown hold (criterion 3):
      // each book is re-seeded with the buyer's held listings from the
      // persisted dry-run records when it is created, so a listing
      // whose dispatch outcome is unknown stays locked across ticks
      // and restarts.  A book's seed uses the timezone recorded on the
      // first of the buyer's rules this tick evaluates; each rule's own
      // spend ledger always uses that rule's recorded timezone.
      const reservationBooks = new Map<string, ReservationBook>();

      for (const rawRule of rules) {
        const rule = rowToAlertRule(rawRule);
        if (!rule.enabled) {
          skipped += 1;
          continue;
        }
        if (!rule.autoBuy.enabled) {
          skipped += 1;
          continue;
        }
        const ruleStartedAt = Date.now();
        const lastRuns = await listScanRunsSince(rawRule.user_id, rule.id, cursorMs);
        if (
          !input.forceScan &&
          lastRuns.length &&
          ruleStartedAt - new Date(lastRuns[0]!.started_at).getTime() <
            rule.autoBuy.coolHours * 3_600_000
        ) {
          skipped += 1;
          continue;
        }

        ran += 1;
        // Consult per-user credentials BEFORE flipping dry-run off.  The runner
        // stays in dry-run whenever the user has not connected their eBay
        // account, so an auto-buy rule with autoBuy.dryRun=false but no eBay
        // OAuth never silently places an order — it logs scan.runner.no_credentials
        // and stays safe.  Future work: load the eBay refresh token, refresh
        // the access token, and call the eBay Order API on `accepted` rows.
        const userCreds = await loadRunUserCredentials(rawRule.user_id, ruleStartedAt);
        // AUTO_BUY_DRY_RUN_FORCE is the global safety kill-switch (Infisical
        // knob): when true, every evaluation stays in dry-run no matter what
        // the rule config says.
        const isDryRun =
          getBooleanSetting("AUTO_BUY_DRY_RUN_FORCE", false) ||
          rule.autoBuy.dryRun ||
          !userCreds.has_ebay ||
          userCreds.ebay_oauth_expired;
        if (!userCreds.has_ebay) {
          console.warn(
            `[scan.runner.no_credentials] rule=${rule.id} user=${rawRule.user_id} reason=ebay_not_connected`,
          );
        } else if (userCreds.ebay_oauth_expired) {
          console.warn(
            `[scan.runner.no_credentials] rule=${rule.id} user=${rawRule.user_id} reason=ebay_token_expired`,
          );
        }

        try {
          const marketplaces: ScanSource[] = rule.marketplaces.filter(
            (m): m is ScanSource => m === "ebay" || m === "mercari",
          );
          const keys = await fetchUserDeskKeys(rawRule.user_id);
          const effectiveQuery = rule.keyword?.trim() || "pokemon";
          const scanResult = await scanAndScore(effectiveQuery, marketplaces, keys, {
            userProxyUrl: userCreds.proxy_url_override,
          });
          const scored = scanResult.rows;
          // Hydrate the spend ledger from this month's persisted runs so
          // the daily / monthly caps hold across ticks (the runner ticks
          // once a minute; a zeroed ledger would enforce the caps per
          // tick, not per day / month).  Dry-run runs bought nothing and
          // do not count as spend — see ledgerFromScanRuns.  The month
          // window — the fetch cutoff and the ledger's own boundaries —
          // is the buyer's recorded timezone when the rule carries one
          // (criterion 4), so a run near a month edge counts in the
          // buyer's month, not the server's.
          const buyerTz = buyerTimeZoneOf(rule.autoBuy);
          const monthStartMs = buyerTz
            ? monthBoundaryInTimeZone(ruleStartedAt, buyerTz)
            : monthBoundary(ruleStartedAt);
          const spendRuns = await listScanRunsSince(rawRule.user_id, rule.id, monthStartMs);
          const ledger = ledgerFromScanRuns(spendRuns, ruleStartedAt, buyerTz);
          let book = reservationBooks.get(rawRule.user_id);
          let seededHolds: RunnerOutcomeUnknownHold[] = [];
          if (!book) {
            // Seed the shared book from the buyer's persisted spend
            // across ALL of their rules, so the cross-filter budgets
            // start from what the buyer already spent today / this
            // month — a zeroed book would let one filter's persisted
            // spend be re-reserved through another filter.
            const userSpendRuns = await listUserScanRunsSince(rawRule.user_id, monthStartMs);
            book = reservationBookFromScanRuns(userSpendRuns, ruleStartedAt, buyerTz);
            // Re-seed outcome-unknown holds from this month's persisted
            // dry-run records (criterion 3): a listing whose dispatch
            // outcome is unknown keeps its reservation and its lock
            // until an authoritative outcome reconciles it, and this
            // tick must refuse it rather than dispatch a second order.
            // alert_runs is a tick-level record, so the buyer's holds
            // are matched by their rule ids.
            const buyerRuleIds = new Set(
              rules.filter((r) => r.user_id === rawRule.user_id).map((r) => r.id),
            );
            const recentAlertRuns = await listAlertRunsSince(monthStartMs);
            const holds = recentAlertRuns.flatMap((run) =>
              outcomeUnknownHoldsFromPerRule(run.per_rule, buyerRuleIds),
            );
            seedOutcomeUnknownHolds(book, holds, ruleStartedAt, buyerTz);
            seededHolds = holds.map((h) => ({
              listingId: h.listingId,
              ruleId: h.ruleId,
              allInCents: h.allInCents,
              reservedAtMs: h.reservedAtMs,
              outcomeUnknownAtMs: h.outcomeUnknownAtMs,
              resolution: "held",
            }));
            reservationBooks.set(rawRule.user_id, book);
          }
          let accepted = 0;
          let rejected = 0;
          let totalCents = 0;
          const quoteBindings: RunnerQuoteBinding[] = [];
          const reservations: RunnerReservation[] = [];
          const reservationRefusals: RunnerReservationRefusal[] = [];
          const candidateRows = scored.filter(
            (row) => row.listing.marketplace === rule.autoBuy.marketplace,
          );
          for (const row of candidateRows.slice(0, maxRowsPerRun())) {
            if (!listingMatchesRule(row, rule)) {
              rejected += 1;
              continue;
            }
            const d = evaluateAutoBuy(rule, row, ruleStartedAt, ledger);
            if (d.kind === "accept") {
              // Final all-in quote binding (phase-2 criterion 1): record
              // the binding verdict in the dry-run result.  No checkout
              // session exists in dry-run, so there is no final
              // pricingSummary.total to bind and the verdict records
              // "final-quote-missing" — a future dispatch must re-run
              // bindFinalQuote with the real final total and honor a
              // refusal before placing any order.
              const binding = bindFinalQuote({
                previewAllInCents: d.allInCents,
                finalTotalCents: null,
                capCents: rule.autoBuy.maxPriceCents,
              });
              quoteBindings.push({
                listingId: row.listing.id,
                status: binding.kind === "bound" ? "bound" : "refused",
                reason: binding.kind === "refused" ? binding.reason : null,
                previewAllInCents: d.allInCents,
                finalTotalCents: binding.finalTotalCents,
                capCents: rule.autoBuy.maxPriceCents,
              });
              // Cross-filter reservation (phase-2 criteria 2 + 5): the
              // candidate counts as this tick's dry-run accept only if
              // it wins the shared reservation; a refusal means another
              // filter (or an earlier row) already claimed the buyer's
              // card slot or the shared remaining budget in this tick.
              const attempt = tryReserve(book, {
                rule,
                listingId: row.listing.id,
                allInCents: d.allInCents,
                now: ruleStartedAt,
              });
              if (attempt.kind === "refused") {
                reservationRefusals.push({
                  listingId: row.listing.id,
                  reason: attempt.reason,
                });
                rejected += 1;
                continue;
              }
              reservations.push({
                listingId: attempt.reservation.listingId,
                ruleId: attempt.reservation.ruleId,
                allInCents: attempt.reservation.allInCents,
                state: attempt.reservation.state,
                reservedAtMs: attempt.reservation.reservedAtMs,
                outcomeUnknownAtMs: attempt.reservation.outcomeUnknownAtMs,
              });
              accepted += 1;
              totalCents += d.allInCents;
              ledger.recentListingIds.set(row.listing.id, ruleStartedAt);
              ledger.spentTodayCents += d.allInCents;
              ledger.spentThisMonthCents += d.allInCents;
            } else {
              rejected += 1;
            }
          }
          const ruleFinishedAt = Date.now();
          const runError = scanResult.errors?.length ? scanResult.errors.join("; ") : null;
          await persistScanRun({
            user_id: rawRule.user_id,
            id: `run-${ruleStartedAt}-${rule.id}`,
            rule_id: rule.id,
            query: effectiveQuery,
            marketplaces: rule.marketplaces,
            row_count: scored.length,
            accepted_count: accepted,
            rejected_count: rejected,
            total_cents: totalCents,
            dry_run: isDryRun,
            auto_buy_enabled: rule.autoBuy.enabled,
            started_at: new Date(ruleStartedAt).toISOString(),
            finished_at: new Date(ruleFinishedAt).toISOString(),
            error: runError,
          });
          perRule.push({
            ruleId: rule.id,
            accepted,
            rejected,
            totalCents,
            error: runError ?? undefined,
            ...(quoteBindings.length ? { quoteBindings } : {}),
            ...(reservations.length ? { reservations } : {}),
            ...(reservationRefusals.length ? { reservationRefusals } : {}),
            ...(seededHolds.length ? { outcomeUnknownHolds: seededHolds } : {}),
          });
        } catch (err) {
          const ruleFinishedAt = Date.now();
          const errMsg = err instanceof Error ? err.message : "unknown";
          perRule.push({
            ruleId: rule.id,
            accepted: 0,
            rejected: 0,
            totalCents: 0,
            error: errMsg,
          });
          await persistScanRun({
            user_id: rawRule.user_id,
            id: `run-${ruleStartedAt}-${rule.id}`,
            rule_id: rule.id,
            query: rule.keyword,
            marketplaces: rule.marketplaces,
            row_count: 0,
            accepted_count: 0,
            rejected_count: 0,
            total_cents: 0,
            dry_run: rule.autoBuy.dryRun,
            auto_buy_enabled: rule.autoBuy.enabled,
            started_at: new Date(ruleStartedAt).toISOString(),
            finished_at: new Date(ruleFinishedAt).toISOString(),
            error: errMsg,
          }).catch(() => undefined);
        }
      }

      output = { ran, skipped, dryRunOnly, perRule };
      if (span) {
        span.setAttribute("scan.runner.ran", ran);
        span.setAttribute("scan.runner.skipped", skipped);
      }
    } catch (err) {
      tickError = err instanceof Error ? err.message : "unknown";
      output = { ran, skipped, dryRunOnly, perRule };
      throw err;
    } finally {
      const tickFinishedAt = Date.now();
      try {
        await persistAlertRun({
          id: alertRunId,
          source: input.source ?? "cron",
          rules_ran: output.ran,
          rules_skipped: output.skipped,
          dry_run_only: dryRunOnly,
          per_rule: output.perRule,
          started_at: new Date(tickStartedAt).toISOString(),
          finished_at: new Date(tickFinishedAt).toISOString(),
          error: tickError,
        });
      } catch (persistErr) {
        const msg = persistErr instanceof Error ? persistErr.message : "persist_alert_run_failed";
        console.error(`[scan.runner.alert_run] id=${alertRunId} error=${msg}`);
      }
    }
    return output;
  });
}

export const runScanRunner = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => parseRunnerInput(input))
  .handler(async ({ data }): Promise<ScanRunnerOutput> => runScanRunnerTick(data));
