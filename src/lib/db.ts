/** Which database backend is active. */
export type DbSource = "neon" | "pglite";

import { getSetting, initAppSettings } from "./server/app-settings";

// Settings (Infisical) load asynchronously at startup, so the database URL is
// resolved lazily on first use — never at import time.  initAppSettings() is
// idempotent; concurrent first calls share one in-flight init.
let settingsInit: Promise<boolean> | null = null;
function ensureSettingsLoaded(): Promise<boolean> {
  settingsInit ??= initAppSettings();
  return settingsInit;
}

// An empty/whitespace DATABASE_URL (an easy misconfig in deploy UIs) must mean
// "unset" — otherwise production would silently run on the PGLite fallback.
function getDatabaseUrl(): string | undefined {
  if (typeof process === "undefined") return undefined;
  return getSetting("DATABASE_URL");
}

/**
 * Active backend: real **Neon** when `DATABASE_URL` is set (deployed / configured
 * sandbox), otherwise a local embedded **PGLite** (Postgres compiled to WASM) so
 * the app has a working database even with nothing configured — the live preview
 * included. Swap in Neon later by just setting `DATABASE_URL`; no code changes.
 *
 * Resolved lazily (not at import time) so the Infisical settings layer, which
 * loads asynchronously at startup, is honored.  See INFISICAL.md.
 */
export function getDbSource(): DbSource {
  return getDatabaseUrl() ? "neon" : "pglite";
}

/**
 * Minimal shared SQL surface, satisfied by both Neon and PGLite. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 */
export interface Sql {
  <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

/**
 * Init state lives on globalThis as promises: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool or run two concurrent PGLite migration passes (whose duplicate
 * `_migrations` insert rejects — and would get memoized, poisoning every later
 * `getSql()`). A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __neonMigratePromise__?: Promise<void>;
  __pgliteInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
};

const NEON_MIGRATE_LOCK_ID = 748291043;

/**
 * Load all SQL migration files from `migrations/`. Uses Vite's `import.meta.glob`
 * when bundled (no runtime fs needed on Vercel) and falls back to `node:fs` in
 * Node.js tests/CLI.
 */
async function loadMigrationFiles(): Promise<Array<[name: string, text: string]>> {
  let migrations: Record<string, string> = {};
  try {
    // Call literal `import.meta.glob` directly (never guard with `typeof import.meta.glob === "function"`):
    // Vite replaces the call with the inlined SQL map at build time, while a `typeof` check
    // survives into the Vercel Node bundle and evaluates to `false` at runtime.
    // Plain Node.js tests fall into `catch` and read `migrations/*.sql` from disk.
    migrations = import.meta.glob("/migrations/*.sql", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
  } catch {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { resolve, join } = await import("node:path");
    const migrationsDir = resolve(process.cwd(), "migrations");
    try {
      const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"));
      for (const file of files) {
        migrations[`/migrations/${file}`] = readFileSync(join(migrationsDir, file), "utf-8");
      }
    } catch {
      // Ignored if migrations dir does not exist in working directory.
    }
  }
  const entries = Object.entries(migrations)
    .map(([path, text]): [string, string] => [path.split("/").pop() as string, text])
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    console.error(
      "[db] No migration files loaded — check Vite glob bundling or migrations/ directory.",
    );
  }
  return entries;
}

async function applyNeonMigrations(pool: import("pg").Pool): Promise<void> {
  globalRef.__neonMigratePromise__ ??= (async () => {
    const files = await loadMigrationFiles();
    if (!files.length) return;
    const client = await pool.connect();
    let locked = false;
    try {
      await client.query("select pg_advisory_lock($1)", [NEON_MIGRATE_LOCK_ID]);
      locked = true;
      await client.query(
        "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
      );
      const doneRows = await client.query<{ name: string }>("select name from _migrations");
      const done = new Set(doneRows.rows.map((r) => r.name));
      for (const [name, text] of files) {
        if (done.has(name)) continue;
        try {
          await client.query("begin");
          await client.query(text);
          await client.query("insert into _migrations (name) values ($1)", [name]);
          await client.query("commit");
          console.log(`[db] applied Neon migration ${name}`);
        } catch (err) {
          try {
            await client.query("rollback");
          } catch {
            // Preserve the original migration error if rollback fails.
          }
          throw err;
        }
      }
    } finally {
      if (locked) {
        await client
          .query("select pg_advisory_unlock($1)", [NEON_MIGRATE_LOCK_ID])
          .catch(() => undefined);
      }
      client.release();
    }
  })().catch((err) => {
    globalRef.__neonMigratePromise__ = undefined;
    throw err;
  });
  return globalRef.__neonMigratePromise__;
}

/**
 * Result-type parity: Postgres sends every value as text plus a type OID — the
 * JS value is the DRIVER's parsing choice, and pg and PGLite disagree (pg:
 * int8 -> string, date -> local-midnight Date; PGLite: int8 -> BigInt, which
 * JSON.stringify rejects, date -> UTC Date). Normalize both so preview and
 * production return identical, JSON-safe shapes:
 *   int8/bigint (incl. count(*)) -> number (past 2^53 loses precision — cast
 *                                   `::text` if you ever need huge integers)
 *   date                         -> 'YYYY-MM-DD' string
 *   interval                     -> Postgres interval text
 * numeric already comes back as a string on both (arbitrary precision).
 */
const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;

/** Wrap a query runner in the tagged-template + `.query()` `Sql` surface. */
function toSql(run: Run): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    // Rebuild with $1, $2, … placeholders so values stay parameterized.
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

function createNeonSql(): Promise<Sql> {
  globalRef.__pgSqlPromise__ ??= (async () => {
    // Regular Postgres driver: node-postgres (`pg`) — works directly with Neon's
    // pooled endpoint. One pool per process; warm serverless instances reuse it.
    const { Pool, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const pool = new Pool({ connectionString: getDatabaseUrl() });
    await applyNeonMigrations(pool);
    return toSql(async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    });
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

async function createPgliteSql(): Promise<Sql> {
  // Embedded Postgres, imported on demand so it never loads on the Neon path.
  // One in-memory instance per process, shared across HMR module instances, so
  // data survives source edits (it resets on dev-server restart).
  globalRef.__pgliteInstance__ ??= (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite({
      parsers: {
        [OID_INT8]: Number,
        [OID_DATE]: identity,
        [OID_INTERVAL]: identity,
      },
    });
    await pg.waitReady;
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    return pg;
  })().catch((err) => {
    globalRef.__pgliteInstance__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteInstance__;

  // Apply migrations/ (the single schema source) so preview matches production.
  // SQL is inlined by the bundler via import.meta.glob (no runtime fs); applied
  // files are tracked in _migrations. Runs once per module instance — so an HMR
  // reload after adding a migration file applies it live — with passes
  // serialized on a global chain so concurrent callers never double-apply.
  const migrate = async (): Promise<void> => {
    const files = await loadMigrationFiles();
    const doneRows = await pg.query<{ name: string }>("select name from _migrations");
    const done = new Set(doneRows.rows.map((r) => r.name));
    for (const [name, text] of files) {
      if (done.has(name)) continue;
      // Apply + record atomically (parity with scripts/migrate.mjs) so a failed
      // statement can't leave a file half-applied but untracked.
      await pg.transaction(async (tx) => {
        await tx.exec(text);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }
  };
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(migrate);
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return toSql(async <T>(text: string, params: unknown[]) => {
    const result = await pg.query<T>(text, params);
    return result.rows;
  });
}

let sqlPromise: Promise<Sql> | null = null;

async function createSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  return getDbSource() === "neon" ? createNeonSql() : createPgliteSql();
}

/**
 * Get the shared, **server-only** SQL client. Neon when `DATABASE_URL` is set,
 * otherwise the local PGLite fallback. Memoized — safe to call per request.
 *
 * Schema comes from `migrations/*.sql`, auto-applied before the first query on
 * both backends — define tables there, never inline in server functions.
 */
export function getSql(): Promise<Sql> {
  sqlPromise ??= (async () => {
    await ensureSettingsLoaded();
    return createSql();
  })().catch((err) => {
    sqlPromise = null; // don't memoize failures — let the next call retry
    throw err;
  });
  return sqlPromise;
}

/**
 * The shared PGLite instance (preview only), with `migrations/*.sql` applied.
 * Lets Better Auth persist to the SAME embedded DB as app data in preview (via a
 * Kysely dialect). Throws when `DATABASE_URL` is set (that path uses Neon).
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  await ensureSettingsLoaded();
  if (getDbSource() !== "pglite") {
    throw new Error("getPglite() is only available on the PGLite fallback (no DATABASE_URL)");
  }
  await getSql();
  const pg = await globalRef.__pgliteInstance__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

/**
 * Finish DB bootstrap before the server handles traffic.
 *
 * - **PGLite** (preview / no `DATABASE_URL`): open the in-memory DB and apply
 *   `migrations/*.sql`. Idempotent — concurrent callers share one promise.
 * - **Neon**: no-op (pool is created lazily on first query).
 *
 * Vite `configureServer` awaits this at dev startup; production imports of this
 * module kick it off immediately (see bottom of file).
 */
export async function ensureDbReady(): Promise<void> {
  await ensureSettingsLoaded();
  return getSql().then(() => undefined);
}

// Server-only eager start: kick PGLite bootstrap as soon as the settings layer
// has loaded in Node (settings init is awaited inside ensureDbReady, so the
// Infisical-provided DATABASE_URL is honored).  Client bundles never hit this
// path (`getSql` throws in the browser).
const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (typeof window === "undefined") {
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
    throw err;
  });
}
