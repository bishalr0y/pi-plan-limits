import {
  CredentialUnavailableError,
  type CredentialCheck,
  type PlanLimitsAdapter,
  type PlanSnapshot,
  type PlanWindow,
} from "../core/types.ts";
import { clampPct, decodeJwtPayload, fetchJson, isObject, num, str, toDate } from "../core/util.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const PI_PROVIDER = "openai-codex";

// ---------- parsing (pure, unit-tested) ----------

/** Label from the window length: 18000 s → "5h", 604800 s → "7d", 2592000 s → "30d". */
export function labelForSeconds(secs: number | undefined, fallback: string): string {
  if (!secs || secs <= 0) return fallback;
  const h = secs / 3600;
  if (h < 24) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

function parseWindow(w: unknown, fallback: string, now: Date, detail = false): PlanWindow | undefined {
  if (!isObject(w)) return;
  const pct = num(w.used_percent) ?? num(w.usedPercent);
  if (pct === undefined) return;
  const after = num(w.reset_after_seconds) ?? num(w.resetAfterSeconds);
  const resetsAt = toDate(w.reset_at ?? w.resetAt) ?? (after !== undefined ? new Date(now.getTime() + after * 1000) : undefined);
  const label = labelForSeconds(num(w.limit_window_seconds) ?? num(w.limitWindowSeconds), fallback);
  return { label, usedPct: clampPct(pct), resetsAt, ...(detail ? { detail } : {}) };
}

const PLAN_NAMES: Record<string, string> = { plus: "Plus", pro: "Pro", team: "Team", business: "Business", enterprise: "Enterprise", free: "Free", edu: "Edu" };

/** Parse `GET /backend-api/wham/usage`. */
export function parseUsageResponse(body: unknown, fetchedAt = new Date()): PlanSnapshot {
  if (!isObject(body)) throw new Error("Codex usage: unexpected response shape");
  const rl = isObject(body.rate_limit) ? body.rate_limit : isObject(body.rateLimit) ? body.rateLimit : undefined;
  const windows: PlanWindow[] = [];
  const primary = parseWindow(rl?.primary_window ?? rl?.primaryWindow, "5h", fetchedAt);
  const secondary = parseWindow(rl?.secondary_window ?? rl?.secondaryWindow, "7d", fetchedAt);
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);
  // Model-specific limits (e.g. a "Spark" model) go to /plan-limits only.
  if (Array.isArray(body.additional_rate_limits)) {
    for (const extra of body.additional_rate_limits) {
      if (!isObject(extra)) continue;
      const name = str(extra.limit_name) ?? str(extra.metered_feature) ?? "model";
      const inner = isObject(extra.rate_limit) ? extra.rate_limit : extra;
      for (const [key, fb] of [["primary_window", "5h"], ["secondary_window", "7d"]] as const) {
        const w = parseWindow(inner[key], fb, fetchedAt, true);
        if (w) windows.push({ ...w, label: `${w.label} ${name}` });
      }
    }
  }
  if (windows.length === 0) throw new Error("Codex usage: no limit windows in response");
  const planRaw = str(body.plan_type) ?? str(body.planType);
  const plan = planRaw ? (PLAN_NAMES[planRaw.toLowerCase()] ?? planRaw) : undefined;
  return { plan, windows, fetchedAt, source: "endpoint" };
}

/** ChatGPT account ID from the access token's `https://api.openai.com/auth` claim. */
export function accountIdFromToken(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  const auth = payload?.["https://api.openai.com/auth"];
  return isObject(auth) ? str(auth.chatgpt_account_id) : undefined;
}

// ---------- adapter ----------

export const codexAdapter: PlanLimitsAdapter = {
  id: "codex",
  displayName: "Codex",
  piProviders: [PI_PROVIDER],

  async hasCredentials(env): Promise<CredentialCheck> {
    const token = await env.getPiApiKey(PI_PROVIDER).catch(() => undefined);
    if (!token) return { ok: false, reason: "not logged in (run /login and pick ChatGPT / Codex)" };
    if (!accountIdFromToken(token)) return { ok: false, reason: "openai-codex credential is not a ChatGPT OAuth token" };
    return { ok: true, source: "pi auth (openai-codex)" };
  },

  async account(env) {
    const token = await env.getPiApiKey(PI_PROVIDER).catch(() => undefined);
    return token && (accountIdFromToken(token) ?? token);
  },

  async fetch(signal, env) {
    // pi owns this OAuth login and refreshes it itself when resolving the key.
    const token = await env.getPiApiKey(PI_PROVIDER).catch(() => undefined);
    if (!token) throw new CredentialUnavailableError("not logged in to openai-codex");
    const accountId = accountIdFromToken(token);
    if (!accountId) throw new CredentialUnavailableError("openai-codex credential is not a ChatGPT OAuth token");
    const body = await fetchJson(USAGE_URL, {
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-Id": accountId,
        Accept: "application/json",
        "User-Agent": "pi-plan-limits",
      },
    });
    return parseUsageResponse(body);
  },
};
