# DD-366 — Reservation Seed + Pricing-Summary Narrowing (2026-12-12)

Fix-forward for the two Kody findings on #628.  Branch: `Muse-Assist/dd366-reservation-seed`.

## Findings and dispositions

1. **Shared reservations ignore persisted buyer-wide spend** (Kody, high, on `scan-runner.server.ts`).  Real: the per-tick `ReservationBook` started at zero while persisted non-dry-run spend was hydrated only into per-rule ledgers, so the shared daily / monthly budgets the reservation enforces did not include what the buyer already spent through another filter.  Fixed: the runner seeds the book once per buyer per tick from `listUserScanRunsSince` (new store read: all of the user's `scan_runs` since the month boundary, no rule filter) through the new pure `reservationBookFromScanRuns`, which reuses `ledgerFromScanRuns` spend semantics (non-dry-run runs only).  The card slot is deliberately not seeded from spend, with the reasoning recorded in the helper's doc comment: `scan_runs` records accepted totals, not card claims, and a non-dry-run evaluation record is not a purchase, so seeding the slot from it would refuse every later candidate on a claim that never happened.
2. **Pricing summary data bypasses boundary validation with type assertions** (Kody, high, on `auto-buy.ts`).  Fixed as suggested: `finalTotalCentsFromPricingSummary` now narrows the unknown summary with `in` checks instead of `as` casts; the runtime guards (typeof / Number.isFinite / positive) are unchanged, and the parser tests pass unchanged.

## Verification

- Targeted: auto-buy + scan-runner tests 43 pass, 0 fail (3 new seed tests).  Full `npm test`, `npm run typecheck`, and ESLint on the touched files run before landing; results in the PR body.
