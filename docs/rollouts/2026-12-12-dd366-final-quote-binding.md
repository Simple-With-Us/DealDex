# DD-366 — Final All-In Quote Binding + Cross-Filter Reservation (2026-12-12)

Lane: MA round-3.  Branch: `Muse-Assist/dd366-final-quote-binding`.  Scope: the dry-run decision layer only.  The runner stays dry-run only; no live buying was enabled, no eBay order-write access was requested or used, no payment instrument was wired, and no real or simulated purchase was placed.

## What landed

- `src/lib/server/auto-buy.ts`: pure `bindFinalQuote({ previewAllInCents, finalTotalCents, capCents })` — the last decision-layer gate before a future dispatch.  It refuses with `final-quote-over-cap` when the final total exceeds the cap (Jet's phase-2 criterion 1 case: $94 preview, $101 final `pricingSummary.total`, $100 cap), with `final-quote-changed` when the final total differs from the preview all-in the caps were evaluated against, and with `final-quote-missing` when the final total is absent, non-finite, or non-positive.  `finalTotalCentsFromPricingSummary` extracts the total in cents from the Money-shaped `pricingSummary.total` (`{ value: "101.00", currency: "USD" }`) and returns null for anything unparseable so the binding fails closed.
- `src/lib/server/auto-buy.ts`: `ReservationBook` / `createReservationBook` / `tryReserve` — the decision-layer half of criterion 2.  One book is shared across all of a buyer's filters in a run, so two overlapping filters cannot both claim the same card against the daily cap: the first accepted candidate reserves its amount against the shared daily / monthly totals and claims the buyer's single card slot for the day (criterion 5 default: one card per buyer account per day across filters, not one per filter).  Refusals are `listing-already-reserved`, `card-slot-claimed`, `daily-cap-reached`, and `monthly-cap-reached`, and a refused attempt mutates nothing.
- `src/lib/server/scan-runner.server.ts`: one reservation book per buyer per tick.  Each accepted candidate records its quote-binding verdict in the per-rule dry-run result (`quoteBindings`), and only counts as a dry-run accept when `tryReserve` wins; refusals are recorded as `reservationRefusals` and successful claims as `reservations`, all persisted through the existing `alert_runs.per_rule` JSON.  No checkout session exists in dry-run, so the binding is recorded with no final total and reads `final-quote-missing` — a future dispatch must re-run `bindFinalQuote` with the real total and honor a refusal.
- `src/lib/server/auto-buy.test.ts`: 15 new tests — the canonical $94 / $101 / $100 binding case, bound and at-cap cases, missing / changed failures, the pricingSummary parser, Jet's $40-left / two-$30-contenders case, card scope across filters with huge caps, shared daily and monthly budget enforcement across filters, double-reservation of one listing, and refusal atomicity.

## Verification

- `node --test src/lib/server/auto-buy.test.ts src/lib/server/scan-runner.test.ts`: 40 pass, 0 fail.
- `npm test`: 445 + 15 pass, 0 fail.  `npm run typecheck`: clean.  ESLint on the three touched source files: clean.

## Remainder (unchanged gates, recorded not built)

- The eBay Order API dispatch itself, and with it unknown-dispatch-outcome recovery tied to real orders (criterion 3): both wait on the order-write scope Jay has not granted.
- Persisting reservations across ticks and restarts: the book is in-memory for one tick; the attempts table that would carry it lands with the Order API work.
- Explicit buyer-timezone day boundaries (criterion 4): the reservation book follows the existing server-local day default, the same default the spend ledger already uses; no buyer timezone exists in the schema yet.
