// Ship preflight verdicts, proven against a local HTTP server — no real
// App Store Connect, no real credentials (a throwaway EC key pair).
//
// The preflight probes through the fleet client (asc-api.mjs), so each
// case also proves the probe carried a JWT signed by the environment key:
// the server records the Authorization header and the test reads the kid
// back out of it.  A single 401 must never be labelled a dead key:  the
// clears-on-retry case is the whole reason the preflight exists.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const preflight = join(here, "ios-asc-key-preflight.mjs");

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" });

function runPreflight(port) {
  return new Promise((resolve) => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ASC_KEY_ID: "PREFLIGHT1",
      ASC_ISSUER_ID: "preflight-issuer",
      ASC_KEY_P8: pem,
      ASC_PREFLIGHT_TARGET: `http://127.0.0.1:${port}/v1/apps?limit=1`,
      ASC_PREFLIGHT_ATTEMPTS: "3",
      ASC_PREFLIGHT_DELAYS_MS: "10,10",
      ASC_PREFLIGHT_TIMEOUT_MS: "15000",
    };
    const child = spawn(process.execPath, [preflight], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// Serves the scripted statuses in order (the last one repeats) and records
// the kid of every Authorization header it sees.
async function serve(statuses, run) {
  const kids = [];
  let hits = 0;
  const server = createServer((req, res) => {
    const auth = req.headers.authorization || "";
    const token = auth.replace(/^Bearer /, "");
    try {
      const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
      kids.push(header.kid || "");
    } catch {
      kids.push("");
    }
    const status = statuses[Math.min(hits, statuses.length - 1)];
    hits++;
    res.setHeader("content-type", "application/json");
    res.statusCode = status;
    res.end(status < 300 ? "{\"data\":[]}" : "{\"errors\":[{\"status\":\"" + status + "\"}]}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const result = await run(server.address().port);
    return { ...result, kids, hits };
  } finally {
    server.close();
  }
}

function verdictOf(stdout) {
  const lines = stdout.split("\n").filter((l) => l.startsWith("ASC PREFLIGHT VERDICT:"));
  assert.equal(lines.length, 1, `expected exactly one verdict line, got: ${stdout}`);
  return lines[0].replace("ASC PREFLIGHT VERDICT: ", "").trim();
}

test("healthy: accepted on the first attempt", async () => {
  const r = await serve([200], runPreflight);
  assert.equal(verdictOf(r.stdout), "healthy");
  assert.equal(r.code, 0);
  assert.equal(r.hits, 1);
  assert.deepEqual(r.kids, ["PREFLIGHT1"]);
});

test("passing rejection: a 401 that clears on retry proceeds", async () => {
  const r = await serve([401, 200], runPreflight);
  assert.equal(verdictOf(r.stdout), "passing-rejection");
  assert.equal(r.code, 0);
  assert.equal(r.hits, 2);
  assert.deepEqual(r.kids, ["PREFLIGHT1", "PREFLIGHT1"]);
});

test("persistent failure: rejections through the bound stop the ship", async () => {
  const r = await serve([401, 401, 401], runPreflight);
  assert.equal(verdictOf(r.stdout), "persistent-failure");
  assert.equal(r.code, 1);
  assert.equal(r.hits, 3);
});

test("unverified: a non-rejection HTTP status reaches no verdict on the key", async () => {
  const r = await serve([500], runPreflight);
  assert.equal(verdictOf(r.stdout), "unverified");
  assert.equal(r.code, 1);
  assert.equal(r.hits, 1);
});

test("unverified: an unreachable probe target reaches no verdict on the key", async () => {
  // Port 1 is closed; the probe cannot be performed at all.
  const r = await runPreflight(1);
  assert.equal(verdictOf(r.stdout), "unverified");
  assert.equal(r.code, 1);
});
