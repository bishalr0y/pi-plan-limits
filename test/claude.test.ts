import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeAdapter, NOT_LOGGED_IN, parseRateLimitDiagnostic, pickToken, parseUsageResponse, planName, snapshotFromMessage, windowLabel } from "../src/adapters/claude.ts";
import { fixture } from "./helpers.ts";

test("endpoint: parses 5h + 7d, skips null codename windows", () => {
  const snap = parseUsageResponse(fixture("claude-oauth-usage.json"));
  assert.deepEqual(snap.windows.map((w) => w.label), ["5h", "7d"]);
  assert.equal(snap.windows[0]!.usedPct, 10.3); // utilization_precise wins
  assert.equal(snap.windows[1]!.usedPct, 74.7);
  assert.equal(snap.windows[0]!.resetsAt?.toISOString(), "2026-12-05T12:30:00.272Z");
  assert.equal(snap.windows[1]!.resetsAt?.toISOString(), "2026-12-06T13:00:00.272Z");
});

test("endpoint: per-model weekly windows, sorted after 5h/7d", () => {
  const snap = parseUsageResponse({
    seven_day_opus: { utilization: 12, resets_at: "2026-12-06T13:00:00Z" },
    seven_day: { utilization: 50, resets_at: null },
    five_hour: { utilization: 3 },
    tangelo: { utilization: 99 },
    extra_usage: { utilization: 1 },
  });
  assert.deepEqual(snap.windows.map((w) => w.label), ["5h", "7d", "7d Opus"]);
  assert.equal(snap.windows[1]!.resetsAt, undefined);
});

test("endpoint: rejects bodies with no windows", () => {
  assert.throws(() => parseUsageResponse({ five_hour: null }));
  assert.throws(() => parseUsageResponse("nope"));
});

test("passive: flattened pi-claude-cli diagnostic", () => {
  const snap = snapshotFromMessage(fixture("claude-diagnostic-message.json"));
  assert.ok(snap);
  assert.equal(snap.source, "pi-claude-cli");
  assert.equal(snap.fetchedAt.getTime(), 1796456971725);
  assert.deepEqual(snap.windows.map((w) => [w.label, Math.round(w.usedPct)]), [["5h", 8], ["7d", 74]]);
  assert.equal(snap.windows[0]!.resetsAt?.getTime(), 1796473800 * 1000);
});

test("passive: nested unifiedWindows also accepted", () => {
  const snap = parseRateLimitDiagnostic({
    type: "pi-claude-cli.rate-limit",
    timestamp: 1,
    details: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1796473800 } } },
  });
  assert.equal(snap?.windows[0]?.usedPct, 50);
});

test("passive: ignores other diagnostics and messages without them", () => {
  assert.equal(snapshotFromMessage({ role: "assistant", diagnostics: [{ type: "other", details: {} }] }), undefined);
  assert.equal(snapshotFromMessage({ role: "assistant" }), undefined);
  assert.equal(claudeAdapter.fromAssistantMessage?.(null), undefined);
});

test("labels and plan names", () => {
  assert.equal(windowLabel("seven_day_sonnet"), "7d Sonnet");
  assert.equal(windowLabel("seven_day_oauth_apps"), "7d Oauth Apps");
  assert.equal(planName("max", "default_claude_max_20x"), "Max 20x");
  assert.equal(planName("pro", "default_claude_ai"), "Pro");
  assert.equal(planName(undefined, "x"), undefined);
});

// ---------- credential sources ----------

const NOW = 1_800_000_000_000;
const tok = (source: string, expiresAt?: number) => ({ accessToken: `sk-ant-oat-${source}`, source, ...(expiresAt ? { expiresAt } : {}) });

test("credentials: first valid source wins, later sources are not read", async () => {
  let piRead = false;
  const pick = await pickToken([
    async () => tok("keychain", NOW + 60_000),
    async () => {
      piRead = true;
      return tok("pi");
    },
  ], NOW);
  assert.deepEqual(pick, { token: tok("keychain", NOW + 60_000) });
  assert.equal(piRead, false);
});

test("credentials: an expired Claude Code login falls through to pi's login", async () => {
  const pick = await pickToken([
    async () => tok("keychain", NOW - 1),
    async () => undefined,
    async () => tok("pi auth (anthropic)"),
  ], NOW);
  assert.deepEqual(pick, { token: tok("pi auth (anthropic)") });
});

test("credentials: only expired tokens reports the first one", async () => {
  const pick = await pickToken([async () => tok("keychain", NOW - 1), async () => tok("file", NOW - 2), async () => undefined], NOW);
  assert.deepEqual(pick, { expired: tok("keychain", NOW - 1) });
});

test("credentials: a failing source is skipped, nothing found is undefined", async () => {
  assert.deepEqual(await pickToken([async () => { throw new Error("denied"); }, async () => tok("pi")], NOW), { token: tok("pi") });
  assert.equal(await pickToken([async () => undefined], NOW), undefined);
});

test("credentials: message names both ways to log in", () => {
  assert.match(NOT_LOGGED_IN, /run `claude`/);
  assert.match(NOT_LOGGED_IN, /\/login anthropic/);
  assert.equal(claudeAdapter.piProviders.includes("anthropic"), true);
});
