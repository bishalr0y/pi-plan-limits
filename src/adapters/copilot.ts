import { CredentialUnavailableError, type AdapterEnv, type PlanLimitsAdapter, type PlanSnapshot } from "../core/types.ts";
import { clampPct, fetchJson, isObject, num, str, toDate } from "../core/util.ts";

const PI_PROVIDER = "github-copilot";
const USAGE_URL = "https://api.github.com/copilot_internal/user";

/** An empty snapshot means GitHub didn't supply a usable AI-credit meter. */
export function parseCopilotUsage(body: unknown, fetchedAt = new Date()): PlanSnapshot {
  const snapshot: PlanSnapshot = { windows: [], fetchedAt, source: "endpoint" };
  if (!isObject(body)) return snapshot;

  snapshot.plan = str(body.copilot_plan);
  const quotas = body.quota_snapshots;
  const premium = isObject(quotas) ? quotas.premium_interactions : undefined;
  if (!isObject(premium) || premium.unlimited === true || (premium.token_based_billing ?? body.token_based_billing) !== true) {
    return snapshot;
  }

  // Use the amount shown in GitHub billing, not entitlement minus quota_remaining.
  const used = num(premium.credits_used);
  const total = num(premium.entitlement);
  if (used === undefined || used < 0 || total === undefined || total <= 0) return snapshot;

  const resetsAt = toDate(body.quota_reset_date);
  snapshot.windows.push({
    label: "monthly",
    quantity: { used, total, unit: "AI credits" },
    usedPct: clampPct((used / total) * 100),
    resetsAt: Number.isFinite(resetsAt?.getTime()) ? resetsAt : undefined,
  });
  return snapshot;
}

async function getOAuthToken(env: AdapterEnv): Promise<string | undefined> {
  const login = await env.getPiCopilotOAuth?.();
  if (!login || (login.enterpriseUrl !== undefined && login.enterpriseUrl !== "github.com")) return;
  if (/^gh[ou]_[A-Za-z0-9_]+$/.test(login.token)) return login.token;
}

export const copilotAdapter: PlanLimitsAdapter = {
  id: "copilot",
  displayName: "GitHub Copilot",
  piProviders: [PI_PROVIDER],
  showUnavailableMeter: true,

  async hasCredentials(env) {
    return await getOAuthToken(env)
      ? { ok: true, source: "pi auth (github-copilot)" }
      : { ok: false, reason: "Copilot OAuth login unavailable" };
  },

  async fetch(signal, env) {
    const token = await getOAuthToken(env);
    if (!token) throw new CredentialUnavailableError("Copilot OAuth login unavailable");
    const body = await fetchJson(USAGE_URL, {
      signal,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "pi-plan-limits",
        "X-GitHub-Api-Version": "2025-04-01",
      },
    });
    return parseCopilotUsage(body);
  },
};
