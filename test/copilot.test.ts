import { test } from "node:test";
import assert from "node:assert/strict";
import { copilotAdapter, parseUserResponse, snapshotUsedPct, tokenFromCopilotConfig, userUrl } from "../src/adapters/copilot.ts";
import { fixture } from "./helpers.ts";

test("premium requests in the footer, unlimited lanes dropped", () => {
  const snap = parseUserResponse(fixture("copilot-user.json"));
  assert.equal(snap.plan, "Pro");
  assert.deepEqual(snap.windows.map((w) => [w.label, Math.round(w.usedPct * 10) / 10, !!w.detail]), [["premium", 42.7, false]]);
  assert.equal(snap.windows[0]!.resetsAt?.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("real Copilot Free reply: plan from SKU, chat + completions, no premium lane", () => {
  const snap = parseUserResponse(fixture("copilot-user-free.json"));
  assert.equal(snap.plan, "Free");
  assert.deepEqual(snap.windows.map((w) => [w.label, w.usedPct, !!w.detail]), [["chat", 0, false], ["compl", 0, false]]);
  assert.equal(snap.windows[0]!.resetsAt?.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("free plan: chat and completions both in the footer", () => {
  const snap = parseUserResponse({
    copilot_plan: "free",
    quota_reset_date: "2027-01-01",
    quota_snapshots: {
      chat: { entitlement: 50, remaining: 10, percent_remaining: 20 },
      completions: { entitlement: 2000, remaining: 1500, percent_remaining: 75 },
    },
  });
  assert.equal(snap.plan, "Free");
  assert.deepEqual(snap.windows.map((w) => [w.label, w.usedPct, !!w.detail]), [["chat", 80, false], ["compl", 25, false]]);
  assert.equal(snap.windows[0]!.resetsAt?.toISOString(), "2027-01-01T00:00:00.000Z");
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
  assert.equal(snapshotUsedPct({ entitlement: 0, remaining: 0, percent_remaining: 100 }), undefined);
  assert.equal(snapshotUsedPct({ unlimited: true, percent_remaining: 0 }), undefined);
  assert.equal(snapshotUsedPct({ has_quota: false, percent_remaining: 0 }), undefined);
  assert.equal(snapshotUsedPct({ remaining: 30 }), undefined);
  assert.equal(snapshotUsedPct({ entitlement: 120, remaining: 30 }), 75);
  assert.equal(snapshotUsedPct({ percent_remaining: -15 }), 100);
  assert.equal(snapshotUsedPct({ entitlement: 500, remaining: 0, percent_remaining: 0 }), 100);
});

test("business seat on usage-based billing: no windows, plan says so", () => {
  const snap = parseUserResponse({
    copilot_plan: "business",
    token_based_billing: true,
    quota_snapshots: { premium_interactions: { unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100 } },
  });
  assert.equal(snap.windows.length, 0);
  assert.equal(snap.plan, "Business · no metered quota");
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

test("uses the GitHub OAuth token from pi's credential, not the session key", async () => {
  const saved = process.env.COPILOT_GITHUB_TOKEN;
  delete process.env.COPILOT_GITHUB_TOKEN;
  const realFetch = globalThis.fetch;
  let seen: { url: string; auth: string | null } | undefined;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen = { url, auth: new Headers(init.headers).get("authorization") };
    return new Response(JSON.stringify(fixture("copilot-user.json")), { status: 200 });
  }) as typeof fetch;
  try {
    const env = {
      getPiApiKey: async () => "tid=session;proxy-ep=proxy.individual.githubcopilot.com",
      readPiCredential: async () => ({ type: "oauth", refresh: "gho_github", access: "tid=session", enterpriseUrl: "acme.ghe.com" }),
    };
    assert.deepEqual(await copilotAdapter.hasCredentials(env), { ok: true, source: "pi auth (github-copilot)" });
    const snap = await copilotAdapter.fetch(new AbortController().signal, env);
    assert.equal(snap.windows[0]!.label, "premium");
    assert.deepEqual(seen, { url: "https://api.acme.ghe.com/copilot_internal/user", auth: "token gho_github" });
  } finally {
    globalThis.fetch = realFetch;
    if (saved !== undefined) process.env.COPILOT_GITHUB_TOKEN = saved;
  }
});
