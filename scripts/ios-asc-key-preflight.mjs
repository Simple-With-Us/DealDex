#!/usr/bin/env node
/**
 * Ship preflight: is the App Store Connect key actually usable right now?
 *
 * WHY THIS EXISTS (2026-12-18): a past DealDex ship run failed with an ASC
 * HTTP 401 against credentials that were in fact valid — Apple rejects a
 * good key transiently.  A single 401 therefore proves nothing, and a ship
 * that treats it as a dead key stops for no reason, while a ship that
 * ignores rejections entirely sails into a full archive + upload attempt
 * with a key Apple will never accept.  This preflight runs before the ship
 * work and returns exactly one verdict:
 *
 *   healthy             the key was accepted on the first attempt
 *   passing-rejection   a 401/403 rejection cleared on a bounded retry —
 *                       the transient Apple-side pattern; the ship proceeds
 *   persistent-failure  every attempt was rejected (401/403) through the
 *                       bound; the ship stops before the shipping work
 *   unverified          the check itself could not reach a verdict (no
 *                       credential resolved, a network failure, a timeout,
 *                       or a non-rejection HTTP status); the ship stops,
 *                       because an unverified key is not a verified one
 *
 * The probe is one read-only GET /v1/apps?limit=1 through the fleet client
 * (scripts/ios-fleet/asc-api.mjs), which resolves the credential exactly
 * the way the ship does — from the environment or from Infisical /asc,
 * never from a key file.  Nothing here prints, logs, or stores a credential
 * value:  the child's output is captured, only the HTTP status and the
 * asc-auth source line are read from it, and the response body is dropped.
 *
 * Bounds: ASC_PREFLIGHT_ATTEMPTS attempts in total (default 3), with
 * ASC_PREFLIGHT_DELAYS_MS between them (default 20000,40000) and a
 * per-attempt timeout of ASC_PREFLIGHT_TIMEOUT_MS (default 30000).  Only
 * rejections are retried:  retrying a non-rejection failure cannot verify
 * the key, so it answers unverified at once.  ASC_PREFLIGHT_TARGET
 * overrides the probe target (a path, or a full URL) for tests.
 *
 * Exit code: 0 for healthy and passing-rejection, 1 for persistent-failure
 * and unverified.  The verdict line is the only line on stdout.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const client = join(here, "ios-fleet", "asc-api.mjs");
const target = process.env.ASC_PREFLIGHT_TARGET || "/v1/apps?limit=1";

const attempts = Math.max(1, Number.parseInt(process.env.ASC_PREFLIGHT_ATTEMPTS || "3", 10) || 3);
const delays = String(process.env.ASC_PREFLIGHT_DELAYS_MS || "20000,40000")
  .split(",")
  .map((s) => Number.parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n) && n >= 0);
const timeoutMs = Math.max(1000, Number.parseInt(process.env.ASC_PREFLIGHT_TIMEOUT_MS || "30000", 10) || 30000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One probe through the fleet client.  Answers { kind: "accepted" },
// { kind: "rejected", status }, or { kind: "inconclusive", reason }.
function probe() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [client, "GET", target], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve({ kind: "inconclusive", reason: `probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ kind: "inconclusive", reason: `probe could not start: ${err.message}` });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) return resolve({ kind: "accepted" });
      const http = /HTTP (\d{3})/.exec(stderr);
      if (code === 2 && http) {
        const status = Number(http[1]);
        if (status === 401 || status === 403) return resolve({ kind: "rejected", status });
        return resolve({ kind: "inconclusive", reason: `probe answered HTTP ${status}, which neither accepts nor rejects the key` });
      }
      if (/asc-auth:/.test(stderr)) {
        return resolve({ kind: "inconclusive", reason: "no App Store Connect credential could be resolved" });
      }
      resolve({ kind: "inconclusive", reason: `probe failed without an HTTP answer (exit ${code})` });
    });
  });
}

let rejections = 0;
let verdict = null;
for (let attempt = 1; attempt <= attempts; attempt++) {
  const res = await probe();
  if (res.kind === "accepted") {
    console.error(`asc-preflight: attempt ${attempt} of ${attempts}: accepted`);
    verdict = rejections > 0 ? "passing-rejection" : "healthy";
    break;
  }
  if (res.kind === "rejected") {
    rejections++;
    console.error(`asc-preflight: attempt ${attempt} of ${attempts}: rejected (HTTP ${res.status})`);
    if (attempt < attempts) {
      const wait = delays[attempt - 1] ?? delays[delays.length - 1] ?? 0;
      if (wait > 0) await sleep(wait);
      continue;
    }
    verdict = "persistent-failure";
    break;
  }
  console.error(`asc-preflight: attempt ${attempt} of ${attempts}: inconclusive (${res.reason})`);
  verdict = "unverified";
  break;
}

console.log(`ASC PREFLIGHT VERDICT: ${verdict}`);
process.exitCode = verdict === "healthy" || verdict === "passing-rejection" ? 0 : 1;
