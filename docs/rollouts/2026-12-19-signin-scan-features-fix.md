# 2026-12-19 — DD-418: Fix sign-in (Apple/Google/X), eBay/Mercari scanning, and unwired features

Seat: ANTIGRAVITY (`HH.3.S`).  Branch: `ag/fix-signin-scan-features`.  Linear: `DD-418`.

## Root causes found on live `dealdex.net`

- **All three sign-in flows failed because database migrations had not run in production.**  `POST /api/native/apple-signin` returned HTTP 500 (`Missing tables user, session, account, verification`), `GET /api/native/oauth?provider=google|twitter` redirected straight to `dealdex://auth?error=sign_in_unavailable` (causing the iOS white auth sheet to open and vanish immediately), and `POST /api/auth/sign-in/social` returned HTTP 500.  `scripts/migrate.mjs` only checked `process.env.DATABASE_URL` and silently exited 0 when `DATABASE_URL` lived in Infisical, while `src/lib/db.ts` skipped migrations for Neon at runtime.
- **Apple Sign In `form_post` and iOS native entitlement gaps.**  Better Auth omitted `https://appleid.apple.com` from `trustedOrigins` and issued the OAuth `state` cookie as `SameSite=Lax`, which browsers drop on Apple's cross-site POST callback.  On iOS, `project.yml`/`DealDex.xcodeproj` lacks `com.apple.developer.applesignin`, so `ASAuthorizationController` fails immediately (error 1000) and `SettingsView` rendered `accountNote` below the fold.
- **eBay and Mercari scans returned 0 rows.**  `r.jina.ai` returned 403 for both eBay and Mercari, Brave returned 429, direct datacenter HTML returned 403, and DDG returned 202.  In addition, `ebay-browse.ts` had four bugs: restricted `buy.item.feed` scope instead of `api_scope`, `buyingOptions:{FIXED}` instead of `FIXED_PRICE`, repeated `filter` params without `priceCurrency:USD`, and default `conditionIds` excluding Pokémon card conditions (`4000`/`2750`).
- **Unwired/stubbed features.**  `/api/settings` used an `x-demo-user`/`x-user-id` stub instead of Better Auth; web `disconnectSettings()` cleared `proxy_url_override` instead of disconnecting eBay; `ebay-oauth.ts` stored PKCE states in memory; `/alerts` preview read nonexistent `dealdex:last-scan-rows`; `alert_rules` had no sync routes; and iOS/Android did not persist saved items/rules or sync them, left Email/SMS stubbed with stale "server-side PR #7" copy, and omitted Pushover delivery.

## Changes

- **Database migrations:** Added `migrations/0012_ebay_oauth_states.sql`, Infisical `DATABASE_URL` lookup in `scripts/migrate.mjs`, and shared advisory-locked `applyNeonMigrations(pool)` in `src/lib/db.ts` called by `ensureDbReady()`.
- **Auth (server, web, iOS, Android):** Updated `src/lib/auth/server.ts` (`ensureDbReady`, `https://appleid.apple.com` in `trustedOrigins`, `storeStateStrategy: "database"`, `SameSite=None; Secure` strictly on the short-lived `state` cookie), `/api/auth/$`, `/api/native/oauth`, `/api/native/apple-signin`, `/login` error handling, iOS `NativeAuth.swift` (`MainActor` web session + Apple OAuth fallback), and Android `AccountScreen.kt` error styling.
- **Marketplaces:** Fixed `ebay-browse.ts`, updated `ebay.ts` (Browse merge + `s-item` parser), `mercari.ts` (proxy pool + `__NEXT_DATA__`/anchor HTML parser), `scan.ts` (proxy forwarding + diagnostic logging), `comps.ts` (Browse API first for active median), and iOS/Android `Market` (direct mobile HTML first + Jina fallback + per-source `/api/native/scan` fallback without keys + `scanNotes`).
- **Settings, alerts, saved sync, native parity:** Secured `/api/settings` with `requireUserId` + real `DELETE` eBay disconnect, persisted `ebay_oauth_states` in Postgres with `EBAY_OAUTH_SCOPES`, fixed `/alerts` preview to read `loadScanCache()`, added `loadUserAlertRules` + server functions + `/api/native/alerts` and `/api/native/saved`, updated iOS `AccountApi.swift` (avoiding `Optional` in `JSONSerialization`), `DeskStore.swift`, `SavedStore.swift`, `DealDexApp.swift`, `DeskModel.swift`, `ScanView.swift`, `SavedView.swift`, `EvaluatorView.swift`, `AlertsView.swift`, `SettingsView.swift`, and Android `Prefs.kt`, `AccountApi.kt`, `DeskViewModel.kt`, `ScanScreen.kt`, `AlertsScreen.kt`, `SettingsScreen.kt`, `EvaluatorScreen.kt`.

## Note on native Apple Sign In entitlement

The `net.dealdex` App ID (`R2FAW69NPD`, Team `CC8UTF7ATG`) is already registered and already configured server-side in `src/lib/auth/social.ts` (`appBundleIdentifier` defaults to `"net.dealdex"`).  For the native Face ID/Touch ID Apple sheet on iOS, only the checked-in `apps/ios/project.yml` / `DealDex.xcodeproj` lacks `DealDex.entitlements` with `com.apple.developer.applesignin: ["Default"]` (regenerate via `xcodegen generate` on macOS).  Until then, iOS falls back to Apple web OAuth via `ASWebAuthenticationSession` (which depends on the database migrations fix in `2026-12-20-fix-prod-db-migrations-glob.md`).

## Verify

- `npm run typecheck` — passed (0 errors).
- `npm run lint` — passed (0 errors, 26 pre-existing warnings).
- `PATH="/opt/fleet-node-24/bin:$PATH" npm test` — passed (476/476 tests + 15/15 `infisical-fetch` tests).
- `npm run build` — passed (exit 0; `.vercel/output` generated; `db:migrate` skips cleanly without `DATABASE_URL`).
- `npm run test:e2e` — passed (10/10 Playwright tests: smoke + 7 full-page visual baselines + 2 footer checks, Chromium v1259).
