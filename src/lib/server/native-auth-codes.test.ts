import assert from "node:assert/strict";
import { test } from "node:test";
import { getSql } from "../db";
import {
  challengeFor,
  newCode,
  redeemCode,
  storeCode,
  storePendingAuth,
  takePendingAuth,
} from "./native-auth-codes";
import { newCode as newVerifier } from "./native-auth-pkce";

// Functional coverage for the DB-backed pending/code exchange in
// native-auth-codes.ts (DD-328).  These run against the embedded PGLite
// database getSql() provides when no DATABASE_URL is configured, so the
// single-use, TTL and burn-on-mismatch behaviour is exercised for real
// instead of regex-grepped from source.

test("a pending state returns its challenge exactly once", async () => {
  const state = newCode();
  const challenge = challengeFor(newVerifier());
  await storePendingAuth(state, challenge);
  assert.equal(await takePendingAuth(state), challenge);
  assert.equal(await takePendingAuth(state), null);
});

test("an unknown pending state returns null", async () => {
  assert.equal(await takePendingAuth(newCode()), null);
});

test("an expired pending state returns null and is consumed", async () => {
  const state = newCode();
  await storePendingAuth(state, challengeFor(newVerifier()));
  const sql = await getSql();
  await sql`
    update native_auth_pending
    set expires_at = now() - interval '1 minute'
    where state = ${state}
  `;
  assert.equal(await takePendingAuth(state), null);
  const rows = await sql`
    select state from native_auth_pending where state = ${state}
  `;
  assert.equal(rows.length, 0);
});

test("a stored code redeems once with the matching verifier", async () => {
  const verifier = newVerifier();
  const code = newCode();
  const session = { token: "token-1", email: "one@example.com" };
  await storeCode(code, challengeFor(verifier), session);
  assert.deepEqual(await redeemCode(code, verifier), session);
  assert.equal(await redeemCode(code, verifier), null);
});

test("a mismatched verifier burns the code", async () => {
  const verifier = newVerifier();
  const code = newCode();
  await storeCode(code, challengeFor(verifier), {
    token: "token-2",
    email: "two@example.com",
  });
  assert.equal(await redeemCode(code, newVerifier()), null);
  // The row was deleted by the failed attempt, so even the correct
  // verifier cannot redeem afterwards.
  assert.equal(await redeemCode(code, verifier), null);
});

test("an expired code returns null even with the matching verifier", async () => {
  const verifier = newVerifier();
  const code = newCode();
  await storeCode(code, challengeFor(verifier), {
    token: "token-3",
    email: "three@example.com",
  });
  const sql = await getSql();
  await sql`
    update native_auth_codes
    set expires_at = now() - interval '1 minute'
    where code = ${code}
  `;
  assert.equal(await redeemCode(code, verifier), null);
});

test("an unknown code returns null", async () => {
  assert.equal(await redeemCode(newCode(), newVerifier()), null);
});
