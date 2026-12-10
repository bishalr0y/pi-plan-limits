import { test } from "node:test";
import assert from "node:assert/strict";
import { copilotAdapter, parseCopilotUsage } from "../src/adapters/copilot.ts";
import { HttpError, type AdapterEnv } from "../src/core/types.ts";

const quota = {
  entitlement: 8000,
  remaining: 5915,
  quota_remaining: 5915.7,
  percent_remaining: 73.9,
  credits_used: 2084,
  unlimited: false,
};
const body = {
  copilot_plan: "enterprise",
  token_based_billing: true,
  quota_reset_date: "2027-01-01",
  quota_snapshots: { premium_interactions: quota },
};
const withQuota = (overrides: Record<string, unknown>) => ({
  ...body,
  quota_snapshots: { premium_interactions: { ...quota, ...overrides } },
});

test("Copilot credits match the billed amount, not the difference from remaining", () => {
  const snapshot = parseCopilotUsage(body);
  const [window] = snapshot.windows;
  assert.deepEqual(window?.quantity, { used: 2084, total: 8000, unit: "AI credits" });
  assert.equal(window?.usedPct, 26.05);
  assert.equal(window?.resetsAt?.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("Copilot accepts zero and fractional usage and caps meter fill at 100%", () => {
  assert.equal(parseCopilotUsage(withQuota({ credits_used: 0 })).windows[0]?.quantity?.used, 0);
  assert.equal(parseCopilotUsage(withQuota({ credits_used: 12.5 })).windows[0]?.quantity?.used, 12.5);
  assert.equal(parseCopilotUsage(withQuota({ credits_used: 8000 })).windows[0]?.usedPct, 100);
  const over = parseCopilotUsage(withQuota({ credits_used: 8010 })).windows[0];
  assert.equal(over?.usedPct, 100);
  assert.equal(over?.quantity?.used, 8010);
});

test("Copilot leaves the meter empty when it cannot read both credit counts", () => {
  const cases = [
    { ...body, token_based_billing: false },
    withQuota({ token_based_billing: false }),
    withQuota({ unlimited: true }),
    withQuota({ entitlement: 0 }),
    withQuota({ entitlement: undefined }),
    withQuota({ credits_used: undefined }),
    withQuota({ credits_used: -1 }),
    withQuota({ credits_used: Infinity }),
    null,
  ];
  for (const value of cases) assert.deepEqual(parseCopilotUsage(value).windows, []);
});

const signal = new AbortController().signal;
const env: AdapterEnv = { getPiApiKey: async () => { throw new Error("must not resolve inference credentials"); } };
const publicEnv: AdapterEnv = { ...env, getPiCopilotOAuth: async () => ({ token: "gho_testonly" }) };

test("Copilot requests the public quota endpoint with the stored OAuth token and no redirects", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const snapshot = await copilotAdapter.fetch(signal, publicEnv);
  assert.equal(snapshot.windows[0]?.quantity?.used, 2084);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0]!.arguments as Parameters<typeof globalThis.fetch>;
  assert.equal(url, "https://api.github.com/copilot_internal/user");
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(init?.redirect, "error");
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer gho_testonly");
});

test("Copilot makes no request without a supported GitHub OAuth credential", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const credentials of [
    undefined,
    { token: "tid=not_a_github_oauth_token" },
    { token: "gho_testonly", enterpriseUrl: "example.ghe.com" },
  ]) {
    const testEnv: AdapterEnv = { ...env, getPiCopilotOAuth: async () => credentials };
    assert.equal((await copilotAdapter.hasCredentials(testEnv)).ok, false);
    await assert.rejects(copilotAdapter.fetch(signal, testEnv));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Copilot passes rate limiting to the shared cache policy", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
  await assert.rejects(copilotAdapter.fetch(signal, publicEnv), (err) =>
    err instanceof HttpError && err.status === 429 && err.retryAfterMs === 60_000,
  );
});
