import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { ensureDbReady, getSql } from "./db";

describe("db migrations bundling and bootstrap", () => {
  it("does not guard import.meta.glob with a runtime typeof check", () => {
    const raw = readFileSync(resolve(process.cwd(), "src/lib/db.ts"), "utf-8");
    const code = raw.replace(/^\s*\/\/.*$/gm, "");
    // Vite replaces the `import.meta.glob(...)` call expression at build time,
    // but leaves `typeof import.meta.glob === "function"` in the Node bundle,
    // where it evaluates to `false` on Vercel and skips all SQL migrations.
    assert.doesNotMatch(code, /typeof\s*\(?\s*import\.meta\b[^;\n]*\.glob\b/);
    assert.match(code, /import\.meta\.glob\(\s*"\/migrations\/\*\.sql"/);
  });

  it("applies every migration file and creates auth and OAuth tables", async () => {
    await ensureDbReady();
    const sql = await getSql();

    const expectedFiles = readdirSync(resolve(process.cwd(), "migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    assert.ok(expectedFiles.length >= 12);

    const applied = await sql<{ name: string }>`select name from _migrations order by name`;
    const appliedNames = new Set(applied.map((r) => r.name));
    for (const file of expectedFiles) {
      assert.ok(appliedNames.has(file), `expected migration ${file} to be applied`);
    }

    const tables = await sql<{ table_name: string }>`
      select table_name from information_schema.tables where table_schema = 'public'
    `;
    const tableNames = new Set(tables.map((t) => t.table_name));
    for (const table of [
      "user",
      "session",
      "account",
      "verification",
      "native_auth_pending",
      "ebay_oauth_states",
    ]) {
      assert.ok(tableNames.has(table), `expected table ${table} to exist`);
    }
  });
});
