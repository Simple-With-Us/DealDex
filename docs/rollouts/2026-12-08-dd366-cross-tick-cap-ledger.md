# 2026-12-08 — DD-366: Auto-Buy Caps Now Hold Across Runner Ticks

## What

The scan-runner rebuilt its auto-buy spend ledger from zero on every tick.  The runner ticks once a minute, so the daily and monthly caps in `evaluateAutoBuy` were enforced per tick instead of per day and per month — a rule could have accepted up to its full daily cap every minute once real purchases are enabled.  The store header in `alert-rules-store.ts` already documented the intended behavior ("the ledger is recomputed from the scan_runs rows so spentTodayCents / spentThisMonthCents stay honest across runs"); the runner did not do it.

## Change

- `src/lib/server/auto-buy.ts`: new pure `ledgerFromScanRuns(runs, now)` that rebuilds `spentTodayCents` / `spentThisMonthCents` from persisted scan runs inside the day / month boundaries.  Only non-dry-run runs count as spend — a dry-run run bought nothing, so counting it would block a first real purchase after a day of previews.  Rows with an unparseable start time or a non-positive total are ignored.
- `src/lib/server/scan-runner.server.ts`: the tick now hydrates the ledger from this month's persisted runs for the rule (`listScanRunsSince` from the month boundary) before evaluating rows.
- `src/lib/server/auto-buy.test.ts`: five new tests — window sums, dry-run exclusion, bad-row exclusion, and `evaluateAutoBuy` rejecting with `daily-cap-reached` / `monthly-cap-reached` from a hydrated ledger.

## Still Open (Unchanged by This Note)

- The per-listing cooldown cannot be rebuilt across ticks: `scan_runs` does not record which listing ids a run accepted.  It is enforced within a tick by `applyAutoBuy` and across ticks by the runner's per-rule `coolHours` gate.  A per-listing attempts table lands with the Order API work.
- No real purchase path exists or was added: the runner stays dry-run-only, and the eBay Order API call still waits on an order-write scope for the Browse app.  No real marketplace purchase was placed, authorized, or simulated against a live listing; tests use fixtures only.
- The owner direction's single-card-per-day bound has no config field in the Phase 1 schema the issue body specifies; the cent caps are the enforced bound.  Adding the field is a schema change across web, native, and the store, and is recorded here as the remaining design question for DD-366.

## Verification

- `node --test src/lib/server/auto-buy.test.ts`: 24 pass, 0 fail.
- `npm test`: full suite pass.
- `npm run typecheck`: clean.
- `npx eslint` on the three touched source files: clean.
