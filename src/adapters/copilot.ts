import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CredentialUnavailableError,
  type AdapterEnv,
  type CredentialCheck,
  type PlanLimitsAdapter,
  type PlanSnapshot,
  type PlanWindow,
} from "../core/types.ts";
import { clampPct, fetchJson, isObject, num, str, toDate, type Json } from "../core/util.ts";

const PI_PROVIDER = "github-copilot";
// The headers Copilot editor plugins send; the endpoint is known to answer differently without them.
const HEADERS = {
  Accept: "application/json",
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "X-Github-Api-Version": "2025-04-01",
};

// ---------- parsing (pure, unit-tested) ----------

const LABELS: Record<string, string> = { premium_interactions: "premium", chat: "chat", completions: "compl" };
const labelFor = (key: string) => LABELS[key] ?? key.replace(/_/g, " ");

const PLAN_NAMES: Record<string, string> = {
  free: "Free",
  individual: "Pro",
  individual_pro: "Pro+",
  business: "Business",
  enterprise: "Enterprise",
};

/**
 * Used % of one `quota_snapshots` entry, or undefined when it carries no
 * metered quota: unlimited, not part of the plan, or an all-zero placeholder
 * (e.g. Business seats on usage-based billing).
 */
export function snapshotUsedPct(q: Json): number | undefined {
  if (q.unlimited === true || q.has_quota === false) return undefined;
  const entitlement = num(q.entitlement);
  if (entitlement !== undefined && entitlement <= 0) return undefined;
  const remainingPct = num(q.percent_remaining);
  if (remainingPct !== undefined) return clampPct(100 - remainingPct);
  const remaining = num(q.remaining) ?? num(q.quota_remaining);
  if (entitlement !== undefined && remaining !== undefined) return clampPct((1 - remaining / entitlement) * 100);
  return undefined;
}

/** Parse `GET /copilot_internal/user`. */
export function parseUserResponse(body: unknown, fetchedAt = new Date()): PlanSnapshot {
  if (!isObject(body)) throw new Error("Copilot usage: unexpected response shape");
  const resetsAt = toDate(body.quota_reset_date_utc) ?? toDate(body.quota_reset_date);
  const found = new Map<string, PlanWindow>();

  if (isObject(body.quota_snapshots)) {
    for (const [key, q] of Object.entries(body.quota_snapshots)) {
      if (!isObject(q)) continue;
      const used = snapshotUsedPct(q);
      if (used !== undefined) found.set(key, { label: labelFor(key), usedPct: used, resetsAt });
    }
  }

  // Older free-plan replies: allowance in `monthly_quotas`, what is left in `limited_user_quotas`.
  const monthly = isObject(body.monthly_quotas) ? body.monthly_quotas : {};
  const left = isObject(body.limited_user_quotas) ? body.limited_user_quotas : {};
  const limitedReset = toDate(body.limited_user_reset_date) ?? resetsAt;
  for (const [key, total] of Object.entries(monthly)) {
    const t = num(total);
    const l = num(left[key]);
    if (found.has(key) || !t || t <= 0 || l === undefined) continue;
    found.set(key, { label: labelFor(key), usedPct: clampPct((1 - l / t) * 100), resetsAt: limitedReset });
  }

  // Premium requests are what paid plans run out of; the rest go to /plan-limits only.
  const premium = found.get("premium_interactions");
  const windows = premium
    ? [premium, ...[...found.values()].filter((w) => w !== premium).map((w) => ({ ...w, detail: true }))]
    : [...found.values()];

  // Copilot Free reports `copilot_plan: "individual"`; only the SKU tells it apart from Pro.
  const sku = str(body.access_type_sku)?.toLowerCase() ?? "";
  const planRaw = sku.startsWith("free_limited") ? "free" : str(body.copilot_plan);
  let plan = planRaw ? (PLAN_NAMES[planRaw.toLowerCase()] ?? planRaw) : undefined;
  if (windows.length === 0) plan = plan ? `${plan} · no metered quota` : "no metered quota";
  return { plan, windows, fetchedAt, source: "endpoint" };
}

/** `https://api.github.com/...` or `https://api.<enterprise domain>/...`. */
export function userUrl(enterpriseUrl?: string): string {
  let domain = "github.com";
  if (enterpriseUrl) {
    try {
      domain = new URL(enterpriseUrl.includes("://") ? enterpriseUrl : `https://${enterpriseUrl}`).hostname;
    } catch {
      // keep github.com
    }
  }
  return `https://api.${domain}/copilot_internal/user`;
}

/** OAuth token for github.com from copilot.vim / Copilot CLI's `apps.json` or `hosts.json`. */
export function tokenFromCopilotConfig(body: unknown): string | undefined {
  if (!isObject(body)) return;
  for (const [host, entry] of Object.entries(body)) {
    if (host !== "github.com" && !host.startsWith("github.com:")) continue;
    const token = isObject(entry) ? str(entry.oauth_token) : undefined;
    if (token) return token;
  }
  return;
}

// ---------- credentials (read-only) ----------

type Cred = { token: string; url: string; source: string };

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function copilotConfigDir(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData/Local"), "github-copilot");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "github-copilot");
}

/**
 * The GitHub OAuth token, not the short-lived Copilot session token pi sends
 * with requests: the usage endpoint only accepts the former.
 */
async function resolveCred(env: AdapterEnv): Promise<Cred | undefined> {
  const pi = await env.readPiCredential?.(PI_PROVIDER).catch(() => undefined);
  if (pi?.type === "oauth" && str(pi.refresh)) {
    return { token: str(pi.refresh)!, url: userUrl(str(pi.enterpriseUrl)), source: "pi auth (github-copilot)" };
  }
  const envToken = process.env.COPILOT_GITHUB_TOKEN?.trim();
  if (envToken) return { token: envToken, url: userUrl(), source: "COPILOT_GITHUB_TOKEN" };
  for (const file of ["apps.json", "hosts.json"]) {
    const token = tokenFromCopilotConfig(await readJson(join(copilotConfigDir(), file)));
    if (token) return { token, url: userUrl(), source: `github-copilot/${file}` };
  }
  return undefined;
}

// ---------- adapter ----------

export const copilotAdapter: PlanLimitsAdapter = {
  id: "copilot",
  displayName: "Copilot",
  piProviders: [PI_PROVIDER],

  async hasCredentials(env): Promise<CredentialCheck> {
    const cred = await resolveCred(env);
    return cred ? { ok: true, source: cred.source } : { ok: false, reason: "not logged in (run /login and pick GitHub Copilot)" };
  },

  async fetch(signal, env) {
    const cred = await resolveCred(env);
    if (!cred) throw new CredentialUnavailableError("not logged in to github-copilot");
    // GitHub's older `token` scheme: this endpoint refuses `Bearer`.
    const body = await fetchJson(cred.url, { signal, headers: { ...HEADERS, Authorization: `token ${cred.token}` } });
    return parseUserResponse(body);
  },
};
