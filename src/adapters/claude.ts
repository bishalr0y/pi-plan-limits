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
import { clampPct, fetchJson, isObject, keychainPassword, num, str, toDate, type Json } from "../core/util.ts";

// HARD RULE: Claude Code's OAuth token is read, never refreshed or written.
// Refreshing rotates the refresh token and logs the `claude` CLI out, which
// breaks pi-claude-cli. An expired token means "stale until the CLI renews it".

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const KEYCHAIN_SERVICE = "Claude Code-credentials";
export const RATE_LIMIT_DIAGNOSTIC = "pi-claude-cli.rate-limit";

// ---------- parsing (pure, unit-tested) ----------

const LABELS: Record<string, string> = { five_hour: "5h", seven_day: "7d" };

/** "five_hour" → "5h", "seven_day_opus" → "7d Opus", "seven_day_oauth_apps" → "7d Oauth Apps". */
export function windowLabel(key: string): string {
  if (LABELS[key]) return LABELS[key];
  const m = /^(five_hour|seven_day)_(.+)$/.exec(key);
  if (!m) return key;
  const rest = m[2]!.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return `${LABELS[m[1]!]} ${rest}`;
}

const isWindowKey = (k: string) => /^(five_hour|seven_day)(_[a-z0-9_]+)?$/.test(k);

/** Order: 5h, 7d, then per-model weekly windows alphabetically. */
function sortWindows(entries: Array<[string, PlanWindow]>): PlanWindow[] {
  const rank = (k: string) => (k === "five_hour" ? 0 : k === "seven_day" ? 1 : 2);
  return entries.sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([, w]) => w);
}

/** Parse `GET /api/oauth/usage`. Windows have `utilization` 0–100 and ISO `resets_at`. */
export function parseUsageResponse(body: unknown, fetchedAt = new Date()): PlanSnapshot {
  if (!isObject(body)) throw new Error("Claude usage: unexpected response shape");
  const entries: Array<[string, PlanWindow]> = [];
  for (const [key, value] of Object.entries(body)) {
    if (!isWindowKey(key) || !isObject(value)) continue;
    const pct = num(value.utilization_precise) ?? num(value.utilization);
    if (pct === undefined) continue;
    entries.push([key, { label: windowLabel(key), usedPct: clampPct(pct), resetsAt: toDate(value.resets_at) }]);
  }
  if (entries.length === 0) throw new Error("Claude usage: no limit windows in response");
  return { windows: sortWindows(entries), fetchedAt, source: "endpoint" };
}

/**
 * Parse pi-claude-cli's rate-limit diagnostic. `details` is flattened:
 * `<window>_utilization` (0–1) and `<window>_resetsAt` (Unix seconds).
 * A nested `unifiedWindows` map is accepted too, in case the shape changes.
 */
export function parseRateLimitDiagnostic(diagnostic: unknown): PlanSnapshot | undefined {
  if (!isObject(diagnostic) || diagnostic.type !== RATE_LIMIT_DIAGNOSTIC || !isObject(diagnostic.details)) return;
  const d = diagnostic.details;
  const raw = new Map<string, { util?: number; reset?: unknown }>();
  for (const [k, v] of Object.entries(d)) {
    const m = /^(.+)_(utilization|resetsAt)$/.exec(k);
    if (!m || !isWindowKey(m[1]!)) continue;
    const e = raw.get(m[1]!) ?? {};
    if (m[2] === "utilization") e.util = num(v);
    else e.reset = v;
    raw.set(m[1]!, e);
  }
  if (isObject(d.unifiedWindows)) {
    for (const [k, v] of Object.entries(d.unifiedWindows)) {
      if (isWindowKey(k) && isObject(v) && !raw.has(k)) raw.set(k, { util: num(v.utilization), reset: v.resetsAt });
    }
  }
  const entries: Array<[string, PlanWindow]> = [];
  for (const [k, { util, reset }] of raw) {
    if (util === undefined) continue;
    entries.push([k, { label: windowLabel(k), usedPct: clampPct(util * 100), resetsAt: toDate(reset) }]);
  }
  if (entries.length === 0) return;
  return { windows: sortWindows(entries), fetchedAt: toDate(diagnostic.timestamp) ?? new Date(), source: "pi-claude-cli" };
}

/** Latest rate-limit diagnostic on an assistant message, as a snapshot. */
export function snapshotFromMessage(message: unknown): PlanSnapshot | undefined {
  if (!isObject(message) || !Array.isArray(message.diagnostics)) return;
  for (let i = message.diagnostics.length - 1; i >= 0; i--) {
    const snap = parseRateLimitDiagnostic(message.diagnostics[i]);
    if (snap) return snap;
  }
  return undefined;
}

/** "max" + "default_claude_max_20x" → "Max 20x"; "pro" → "Pro". */
export function planName(subscriptionType?: string, rateLimitTier?: string): string | undefined {
  if (!subscriptionType) return undefined;
  const base = subscriptionType.charAt(0).toUpperCase() + subscriptionType.slice(1);
  const mult = rateLimitTier ? /(\d+x)\b/i.exec(rateLimitTier)?.[1] : undefined;
  return mult ? `${base} ${mult.toLowerCase()}` : base;
}

// ---------- credentials (read-only) ----------

interface ClaudeToken {
  accessToken: string;
  expiresAt?: number;
  plan?: string;
  source: string;
}

function fromClaudeCodeJson(raw: string | undefined, source: string): ClaudeToken | undefined {
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const o: Json | undefined = isObject(parsed) && isObject(parsed.claudeAiOauth) ? parsed.claudeAiOauth : undefined;
  const accessToken = str(o?.accessToken);
  if (!o || !accessToken) return;
  return { accessToken, expiresAt: num(o.expiresAt), plan: planName(str(o.subscriptionType), str(o.rateLimitTier)), source };
}

async function readToken(env: AdapterEnv): Promise<ClaudeToken | undefined> {
  const kc = fromClaudeCodeJson(await keychainPassword(KEYCHAIN_SERVICE), "macOS Keychain");
  if (kc) return kc;
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const file = fromClaudeCodeJson(await readFile(join(dir, ".credentials.json"), "utf8").catch(() => undefined), "~/.claude/.credentials.json");
  if (file) return file;
  // pi's own `anthropic` OAuth login. pi manages that token itself; API keys
  // (sk-ant-api…) cannot read plan usage, so only OAuth tokens qualify.
  const piKey = await env.getPiApiKey("anthropic").catch(() => undefined);
  if (piKey?.startsWith("sk-ant-oat")) return { accessToken: piKey, source: "pi auth (anthropic)" };
  return undefined;
}

// ---------- adapter ----------

let lastPlan: string | undefined;

export const claudeAdapter: PlanLimitsAdapter = {
  id: "claude",
  displayName: "Claude",
  piProviders: ["pi-claude-cli", "anthropic", "claude-code"],

  async hasCredentials(env): Promise<CredentialCheck> {
    const t = await readToken(env);
    return t ? { ok: true, source: t.source } : { ok: false, reason: "no Claude Code OAuth login found (run `claude` and log in)" };
  },

  async fetch(signal, env) {
    const t = await readToken(env);
    if (!t) throw new CredentialUnavailableError("no Claude Code OAuth login found");
    if (t.plan) lastPlan = t.plan;
    if (t.expiresAt && t.expiresAt <= Date.now()) {
      throw new CredentialUnavailableError("Claude token expired; waiting for the claude CLI to renew it");
    }
    const body = await fetchJson(USAGE_URL, {
      signal,
      headers: {
        Authorization: `Bearer ${t.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
        "User-Agent": "pi-plan-limits",
      },
    });
    return { ...parseUsageResponse(body), plan: t.plan };
  },

  fromAssistantMessage(message) {
    const snap = snapshotFromMessage(message);
    return snap && lastPlan ? { ...snap, plan: lastPlan } : snap;
  },
};
