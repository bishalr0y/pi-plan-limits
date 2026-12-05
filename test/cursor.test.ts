import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsage } from "../src/adapters/cursor.ts";
import { fixture } from "./helpers.ts";

test("weekly included usage with plan info", () => {
  const snap = parseUsage(fixture("cursor-current-period-usage.json"), fixture("cursor-plan-info.json"));
  assert.equal(snap.plan, "Plus");
  const [main, ...rest] = snap.windows;
  assert.equal(main!.label, "wk");
  assert.ok(Math.abs(main!.usedPct - 0.769) < 0.01); // already a percentage, not a fraction
  assert.equal(main!.resetsAt?.getTime(), 1797054447610);
  assert.ok(rest.every((w) => w.detail)); // only the main window goes to the footer
});

test("without plan info: billing cycle end, generic label", () => {
  const snap = parseUsage({ billingCycleEnd: "1797054447610", planUsage: { includedSpend: 500, limit: 2000 } });
  assert.equal(snap.windows[0]!.label, "cycle");
  assert.equal(snap.windows[0]!.usedPct, 25);
  assert.equal(snap.plan, undefined);
});

test("on-demand spend limit becomes a detail window", () => {
  const snap = parseUsage({ planUsage: { totalPercentUsed: 100 }, spendLimitUsage: { individualLimit: 2000, individualUsed: 500 } });
  const od = snap.windows.find((w) => w.label === "on-demand");
  assert.equal(od?.usedPct, 25);
  assert.equal(od?.detail, true);
});

test("rejects non-object bodies", () => {
  assert.throws(() => parseUsage(null));
});
