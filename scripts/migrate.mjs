#!/usr/bin/env node
/**
 * Deploy-time database migrator (node-postgres, `pg`).
 *
 * Runs during `npm run build` — on every Vercel deploy — applying pending files
 * in ../migrations to DATABASE_URL. Each file is applied in one transaction and
 * recorded in a `_migrations` table, so it runs once and is safe to re-run.
 *
 * No DATABASE_URL (local / preview builds) -> skip; the PGLite fallback applies
 * the same files at startup instead (see src/lib/db.ts).
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import { listSecretsRaw, loginUniversalAuth } from "./infisical-fetch.mjs";

const DEALDEX_INFISICAL_ENV = "prod";

async function resolveDatabaseUrl(env = process.env) {
  const direct = env.DATABASE_URL?.trim();
  if (direct) return direct;

  const clientId = (
    env.INFISICAL_CLIENT_ID ||
    env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID ||
    ""
  ).trim();
  const clientSecret = (
    env.INFISICAL_CLIENT_SECRET ||
    env.INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET ||
    ""
  ).trim();
  if (!clientId || !clientSecret) return "";

  const siteUrl = (env.INFISICAL_SITE_URL || "https://app.infisical.com")
    .trim()
    .replace(/\/+$/, "");
  const projectId = (env.INFISICAL_PROJECT_ID || "").trim();
  if (!projectId) {
    console.warn(
      "[migrate] INFISICAL_PROJECT_ID is not set — cannot look up DATABASE_URL in Infisical.",
    );
    return "";
  }
  try {
    const token = await loginUniversalAuth({ siteUrl, clientId, clientSecret });
    const secrets = await listSecretsRaw({
      siteUrl,
      token,
      projectId,
      environment: DEALDEX_INFISICAL_ENV,
      secretPath: "/",
    });
    return secrets.get("DATABASE_URL")?.trim() || "";
  } catch (err) {
    const reason = err instanceof Error ? err.name : "unknown error";
    console.warn(`[migrate] Infisical DATABASE_URL lookup failed (${reason}).`);
    return "";
  }
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

async function main() {
  const databaseUrl = await resolveDatabaseUrl();
  if (!databaseUrl) {
    console.log(
      "[migrate] DATABASE_URL not set — skipping (runtime migration will apply pending files once DATABASE_URL is available).",
    );
    return;
  }

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const applied = new Set(
      (await client.query("SELECT name FROM _migrations")).rows.map((r) => r.name),
    );

    let files;
    try {
      files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    } catch {
      console.log("[migrate] no migrations/ directory — nothing to do.");
      return;
    }

    let count = 0;
    for (const name of files) {
      if (applied.has(name)) continue;
      const text = await readFile(join(migrationsDir, name), "utf8");
      try {
        await client.query("BEGIN");
        // pg's simple-query protocol runs a whole multi-statement file at once.
        await client.query(text);
        await client.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        console.error(`[migrate] error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // ROLLBACK fails when the connection died — keep the original error.
        }
        throw err;
      }
      console.log(`[migrate] applied ${name}`);
      count += 1;
    }
    console.log(count ? `[migrate] done — ${count} migration(s) applied.` : "[migrate] up to date.");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[migrate] failed:", err?.message || err);
  // pg errors carry the context needed to debug a bad SQL file.
  for (const key of ["code", "detail", "hint", "position", "where"]) {
    if (err?.[key] != null) console.error(`[migrate]   ${key}: ${err[key]}`);
  }
  process.exit(1);
});
