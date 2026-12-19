import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alertRuleClientToRow,
  alertRuleRowToClient,
  normalizeAlertRule,
} from "./alerts";

describe("alert rule normalization and round-trip", () => {
  it("strips unsupported email/sms flags when converting to DB row", () => {
    const rule = normalizeAlertRule({
      id: "rule-1",
      name: "Steals",
      keyword: "charizard",
      marketplaces: ["ebay"],
      verdicts: ["steal", "good"],
      minSpread: 0.2,
      maxPrice: 75,
      condition: "raw",
      channels: { native: true, email: true, sms: true, pushover: true },
      pushoverUser: "u-1",
      pushoverToken: "t-1",
      autoBuy: { enabled: true, dryRun: false, maxPriceCents: 5000, minSpread: 0.2 },
    });
    const row = alertRuleClientToRow("user-1", rule);
    assert.equal(row.channels.email, false);
    assert.equal(row.channels.sms, false);
    assert.equal(row.channels.pushover, true);
    assert.equal(row.channels.native, true);

    const roundTrip = alertRuleRowToClient(row);
    assert.equal(roundTrip.id, "rule-1");
    assert.equal(roundTrip.keyword, "charizard");
    assert.equal(roundTrip.pushoverUser, "u-1");
    assert.equal(roundTrip.autoBuy.maxPriceCents, 5000);
    assert.deepEqual(roundTrip.marketplaces, ["ebay"]);
  });

  it("defaults empty payloads safely", () => {
    const rule = normalizeAlertRule({});
    assert.ok(rule.id.length > 0);
    assert.equal(rule.enabled, true);
    assert.deepEqual(rule.marketplaces, ["ebay", "mercari"]);
    assert.deepEqual(rule.verdicts, ["steal", "good"]);
    assert.equal(rule.autoBuy.dryRun, true);
  });
});
