# 2026-12-20 — DD-418: Fix Vercel production DB migrations (`import.meta.glob`)

Seat: ANTIGRAVITY (`HH.3.S`).  Branch: `ag/fix-prod-db-migrations`.  Refs: `DD-418`.

## Root cause caught on live `dealdex.net` after PR #654

After PR #654 (`7a281b14`) merged and deployed, live probes against `https://dealdex.net` still failed on every auth route:

- `GET /api/auth/get-session` → HTTP 500 (`HTTPError`)
- `POST /api/auth/sign-in/social` (Google, Apple, X) → HTTP 500 (`HTTPError`)
- `POST /api/native/apple-signin` → HTTP 500 (`Database schema mismatch: Missing tables user, session, account, verification`)
- `GET /api/native/oauth?provider=google|twitter|apple` → HTTP 302 `dealdex://auth?error=sign_in_unavailable`
- `GET /api/native/alerts` → HTTP 500 (`HTTPError`)

Inspecting `.vercel/output/functions/__server.func/_ssr/db-*.mjs` revealed why: `loadMigrationFiles()` in `src/lib/db.ts` wrapped `import.meta.glob("/migrations/*.sql", ...)` inside `if (typeof (import.meta as { glob?: unknown }).glob === "function")`.  Vite replaced the `import.meta.glob(...)` call with the 12 inlined SQL strings (`_0001_auth_default` through `_0012_ebay_oauth_states_default`), **but preserved `if (typeof import.meta.glob === "function")` in the production bundle**.  In Node.js on Vercel, `typeof import.meta.glob` is `"undefined"`, so the `if` branch never executed, the `else` branch looked for `migrations/` on disk (absent in the serverless bundle), and `loadMigrationFiles()` silently returned `[]`.  Zero tables were created on either Neon or PGLite.

## Changes

- **`src/lib/db.ts`:** Replaced `if (typeof import.meta.glob === "function")` with a `try/catch` around the literal `import.meta.glob("/migrations/*.sql", { query: "?raw", import: "default", eager: true })`.  Vite replaces the call unconditionally with the inlined SQL map (leaving zero runtime `typeof` guard), while plain Node.js tests catch the `TypeError` and fall back to reading `migrations/*.sql` from disk.  Logs `console.error` if zero migration entries load.
- **`src/lib/marketplaces/scan.ts`:** Added `await initAppSettings()` at the start of `scanAndScore()` so cold-start scan invocations always read Infisical `EBAY_APP_ID`, `EBAY_CERT_ID`, and `PROXY_URL_LIST` before `defaultServerEnv()`.
- **`src/lib/db-migrations.test.ts`:** Regression test asserting `src/lib/db.ts` has no `typeof import.meta.glob` guard and asserting `ensureDbReady()` applies every migration file and creates `user`, `session`, `account`, `verification`, `native_auth_pending`, and `ebay_oauth_states`.
- **`docs/rollouts/2026-12-19-signin-scan-features-fix.md`:** Clarified that `net.dealdex` (`R2FAW69NPD`, Team `CC8UTF7ATG`) is already registered and already configured server-side (`appBundleIdentifier: "net.dealdex"`); only the checked-in `apps/ios/project.yml` / `DealDex.xcodeproj` lacks `DealDex.entitlements` (`com.apple.developer.applesignin`) for the native Face ID sheet.

## Verify

- `npm run typecheck` — passed (0 errors).
- `npm run lint` — passed (0 errors, 26 pre-existing warnings).
- `PATH="/opt/fleet-node-24/bin:$PATH" npm test` — passed (478/478 unit tests + 15/15 `infisical-fetch` tests).
- `npm run build` — passed (exit 0); inspected `.vercel/output/functions/__server.func/_ssr/db-B0K_yvYM.mjs` and confirmed `typeof import.meta.glob` is absent (`false`) while `_0001_auth_default` through `_0012_ebay_oauth_states_default` are unconditionally inlined inside `try/catch`.
- `npm run test:e2e` — passed (10/10 Playwright tests: smoke + 7 full-page visual baselines + 2 footer checks, Chromium v1259).
