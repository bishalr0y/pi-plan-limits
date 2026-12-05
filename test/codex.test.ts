import { test } from "node:test";
import assert from "node:assert/strict";
import { accountIdFromToken, labelForSeconds, parseUsageResponse } from "../src/adapters/codex.ts";
import { fixture } from "./helpers.ts";

test("parses primary + secondary, extra model limits as detail", () => {
  const snap = parseUsageResponse(fixture("codex-wham-usage.json"));
  assert.equal(snap.plan, "Pro");
  assert.deepEqual(
    snap.windows.map((w) => [w.label, w.usedPct, !!w.detail]),
    [["5h", 22, false], ["7d", 61, false], ["5h Spark", 5, true]],
  );
  assert.equal(snap.windows[0]!.resetsAt?.getTime(), 1796473800 * 1000);
});

test("falls back to reset_after_seconds", () => {
  const now = new Date("2026-12-05T00:00:00Z");
  const snap = parseUsageResponse({ rate_limit: { primary_window: { used_percent: 1, reset_after_seconds: 60 } } }, now);
  assert.equal(snap.windows[0]!.resetsAt?.getTime(), now.getTime() + 60_000);
  assert.equal(snap.windows[0]!.label, "5h");
});

test("window labels from seconds", () => {
  assert.equal(labelForSeconds(18000, "x"), "5h");
  assert.equal(labelForSeconds(604800, "x"), "7d");
  assert.equal(labelForSeconds(2592000, "x"), "30d");
  assert.equal(labelForSeconds(undefined, "x"), "x");
});

test("rejects bodies with no windows", () => {
  assert.throws(() => parseUsageResponse({ rate_limit: null }));
});

test("account id from JWT claim", () => {
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-1" } })).toString("base64url");
  assert.equal(accountIdFromToken(`h.${payload}.s`), "acc-1");
  assert.equal(accountIdFromToken("not-a-jwt"), undefined);
});
