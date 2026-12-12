import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copilotAdapter, isGitHubToken, laneUsage, parseUserResponse, tokenFromCopilotConfig, userUrl } from "../src/adapters/copilot.ts";
import { formatReport, formatStatus } from "../src/core/format.ts";
import type { AdapterEnv } from "../src/core/types.ts";
import { fixture } from "./helpers.ts";

const NOW = new Date("2026-12-12T09:00:00Z");

// ---------- parsing ----------

test("paid plan (#1): credits from credits_used / entitlement, with counts", () => {
  const snap = parseUserResponse(fixture("copilot-user-paid.json"), NOW);
  assert.equal(snap.plan, "Enterprise");
  assert.equal(snap.windows.length, 1);
  const w = snap.windows[0]!;
  assert.equal(w.label, "credits");
  assert.equal(w.usedPct, 26.05);
  assert.deepEqual(w.quantity, { used: 2084, total: 8000, unit: "credits" });
  assert.equal(w.resetsAt?.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("paid plan (#1): footer and /plan-limits output", () => {
  const snap = parseUserResponse(fixture("copilot-user-paid.json"), NOW);
  // The reset is midnight UTC: "Jan 1" or "Dec 31" depending on the local time zone.
  assert.match(formatStatus(snap, { name: "Copilot", now: NOW }), /^Copilot credits ━──── 26% ↻(Jan 1|Dec 31)$/);
  assert.match(formatReport([{ name: "Copilot", snapshot: snap }], NOW), /credits {2}━{5}─{15} {3}26% {2}2,084 \/ 8,000 credits {2}resets in /);
});

test("without credits_used the % falls back to percent_remaining, no counts", () => {
  const snap = parseUserResponse(fixture("copilot-user.json"));
  assert.equal(snap.plan, "Pro");
  assert.deepEqual(snap.windows.map((w) => [w.label, Math.round(w.usedPct * 10) / 10, !!w.detail, w.quantity]), [["credits", 42.7, false, undefined]]);
});

test("over the allowance: 100% with the real count", () => {
  const u = laneUsage({ entitlement: 8000, credits_used: 8010, percent_remaining: -0.1 });
  assert.deepEqual(u, { usedPct: 100, quantity: { used: 8010, total: 8000, unit: "credits" } });
});

test("fractional and zero credits", () => {
  assert.deepEqual(laneUsage({ entitlement: 300, credits_used: 12.5 })?.quantity, { used: 12.5, total: 300, unit: "credits" });
  assert.equal(laneUsage({ entitlement: 300, credits_used: 0, percent_remaining: 100 })?.usedPct, 0);
});

test("real Copilot Free reply is unchanged: chat + completions, no counts", () => {
  const snap = parseUserResponse(fixture("copilot-user-free.json"));
  assert.equal(snap.plan, "Free");
  assert.deepEqual(snap.windows.map((w) => [w.label, w.usedPct, !!w.detail, w.quantity]), [["chat", 0, false, undefined], ["compl", 0, false, undefined]]);
  assert.equal(snap.windows[0]!.resetsAt?.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("free plan: chat and completions both in the footer", () => {
  const snap = parseUserResponse({
    copilot_plan: "free",
    quota_reset_date: "2027-01-01",
    quota_snapshots: {
      chat: { entitlement: 50, remaining: 10, percent_remaining: 20, credits_used: 0 },
      completions: { entitlement: 2000, remaining: 1500, percent_remaining: 75, credits_used: 0 },
    },
  });
  assert.equal(snap.plan, "Free");
  assert.deepEqual(snap.windows.map((w) => [w.label, w.usedPct, !!w.detail, w.quantity]), [["chat", 80, false, undefined], ["compl", 25, false, undefined]]);
});

test("legacy monthly_quotas / limited_user_quotas", () => {
  const snap = parseUserResponse({
    copilot_plan: "free",
    limited_user_reset_date: "2027-01-05",
    monthly_quotas: { chat: "500", completions: 300 },
    limited_user_quotas: { chat: 125, completions: "75" },
  });
  assert.deepEqual(snap.windows.map((w) => [w.label, w.usedPct]), [["chat", 75], ["compl", 75]]);
  assert.equal(snap.windows[0]!.resetsAt?.toISOString(), "2027-01-05T00:00:00.000Z");
});

test("placeholders, unlimited and missing quotas carry no window", () => {
  assert.equal(laneUsage({ entitlement: 0, remaining: 0, percent_remaining: 100, credits_used: 31 }), undefined);
  assert.equal(laneUsage({ unlimited: true, percent_remaining: 0, credits_used: 31 }), undefined);
  assert.equal(laneUsage({ has_quota: false, percent_remaining: 0 }), undefined);
  assert.equal(laneUsage({ remaining: 30 }), undefined);
  assert.deepEqual(laneUsage({ entitlement: 120, remaining: 30 }), { usedPct: 75 });
  assert.deepEqual(laneUsage({ percent_remaining: -15 }), { usedPct: 100 });
  assert.deepEqual(laneUsage({ entitlement: 8000, credits_used: -1, percent_remaining: 50 }), { usedPct: 50 });
});

test("usage-billed seat with no allowance: no windows, plan says so", () => {
  for (const premium of [
    { unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100, credits_used: 31 },
    { entitlement: 0, remaining: 0, percent_remaining: 100, credits_used: 31 },
  ]) {
    const snap = parseUserResponse({ copilot_plan: "business", token_based_billing: true, quota_snapshots: { premium_interactions: premium } });
    assert.equal(snap.windows.length, 0);
    assert.equal(snap.plan, "Business · no metered quota");
  }
});

test("rejects non-object bodies", () => {
  assert.throws(() => parseUserResponse(null));
});

test("enterprise URL", () => {
  assert.equal(userUrl(), "https://api.github.com/copilot_internal/user");
  assert.equal(userUrl("company.ghe.com"), "https://api.company.ghe.com/copilot_internal/user");
  assert.equal(userUrl("https://company.ghe.com/"), "https://api.company.ghe.com/copilot_internal/user");
});

test("token from copilot.vim config, github.com only", () => {
  assert.equal(tokenFromCopilotConfig({ "github.com:Iv1.abc": { oauth_token: "gho_1", user: "u" } }), "gho_1");
  assert.equal(tokenFromCopilotConfig({ "github.com": { oauth_token: "gho_2" } }), "gho_2");
  assert.equal(tokenFromCopilotConfig({ "ghe.example.com": { oauth_token: "x" } }), undefined);
  assert.equal(tokenFromCopilotConfig(undefined), undefined);
});

test("GitHub token shapes", () => {
  for (const t of ["gho_abc123", "ghu_ABC_def", "ghp_x1", "github_pat_11AB_cd"]) assert.equal(isGitHubToken(t), true, t);
  for (const t of ["tid=session;proxy-ep=proxy.individual.githubcopilot.com", "ghs_server", "sk-ant-oat-x", "gho_", "gho_a b", ""]) {
    assert.equal(isGitHubToken(t), false, t);
  }
});

// ---------- credentials and request ----------

/** No ambient tokens: empty copilot.vim dir, no COPILOT_GITHUB_TOKEN; fetch recorded. */
function isolate(t: TestContext, respond: () => Response = () => Response.json(fixture("copilot-user-paid.json"))) {
  const dir = mkdtempSync(join(tmpdir(), "pl-copilot-"));
  const saved = { xdg: process.env.XDG_CONFIG_HOME, token: process.env.COPILOT_GITHUB_TOKEN };
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.COPILOT_GITHUB_TOKEN;
  t.after(() => {
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
    if (saved.token !== undefined) process.env.COPILOT_GITHUB_TOKEN = saved.token;
    rmSync(dir, { recursive: true, force: true });
  });
  return t.mock.method(globalThis, "fetch", async () => respond());
}

const envWith = (refresh: string, enterpriseUrl?: string): AdapterEnv => ({
  getPiApiKey: async () => "tid=session;proxy-ep=proxy.individual.githubcopilot.com",
  readPiCredential: async () => ({ type: "oauth", refresh, access: "tid=session", ...(enterpriseUrl ? { enterpriseUrl } : {}) }),
});

test("sends pi's GitHub OAuth token (not the session key), with redirects off", async (t) => {
  const fetch = isolate(t);
  const env = envWith("ghu_github", "acme.ghe.com");
  assert.deepEqual(await copilotAdapter.hasCredentials(env), { ok: true, source: "pi auth (github-copilot)" });
  const snap = await copilotAdapter.fetch(new AbortController().signal, env);
  assert.equal(snap.windows[0]!.label, "credits");
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0]!.arguments as [string, RequestInit];
  assert.equal(url, "https://api.acme.ghe.com/copilot_internal/user");
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("authorization"), "token ghu_github");
});

test("a token not shaped like GitHub's is never sent, and the reason is shown", async (t) => {
  const fetch = isolate(t);
  const env = envWith("tid=not-a-github-token");
  const check = await copilotAdapter.hasCredentials(env);
  assert.equal(check.ok, false);
  assert.match(!check.ok ? check.reason : "", /pi auth \(github-copilot\): not a GitHub token, not sent/);
  await assert.rejects(copilotAdapter.fetch(new AbortController().signal, env), /not a GitHub token/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a bad pi token is skipped in favour of a valid COPILOT_GITHUB_TOKEN", async (t) => {
  const fetch = isolate(t);
  process.env.COPILOT_GITHUB_TOKEN = "github_pat_11AB_cd";
  const env = envWith("tid=not-a-github-token");
  assert.deepEqual(await copilotAdapter.hasCredentials(env), { ok: true, source: "COPILOT_GITHUB_TOKEN" });
  await copilotAdapter.fetch(new AbortController().signal, env);
  const [url, init] = fetch.mock.calls[0]!.arguments as [string, RequestInit];
  assert.equal(url, "https://api.github.com/copilot_internal/user");
  assert.equal(new Headers(init.headers).get("authorization"), "token github_pat_11AB_cd");
});

test("no credentials anywhere: not logged in, no request", async (t) => {
  const fetch = isolate(t);
  const env: AdapterEnv = { getPiApiKey: async () => undefined, readPiCredential: async () => undefined };
  assert.deepEqual(await copilotAdapter.hasCredentials(env), { ok: false, reason: "not logged in (run /login and pick GitHub Copilot)" });
  assert.equal(fetch.mock.callCount(), 0);
});
