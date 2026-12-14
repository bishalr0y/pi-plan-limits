import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import {
  CredentialUnavailableError,
  type AdapterEnv,
  type CredentialCheck,
  type PlanLimitsAdapter,
  type PlanSnapshot,
  type PlanWindow,
} from "../core/types.ts";
import { clampPct, decodeJwtPayload, fetchJson, isObject, keychainPassword, num, run, str, toDate } from "../core/util.ts";

const BACKEND = "https://api2.cursor.sh";
const PI_PROVIDER = "cursor";
// pi-cursor-sdk reports this when logged out; it is not a real key.
const PLACEHOLDERS = new Set(["pi-cursor-sdk-cursor-api-key-placeholder", "CURSOR_API_KEY", "$CURSOR_API_KEY", "${CURSOR_API_KEY}"]);

// ---------- parsing (pure, unit-tested) ----------

const PERIOD_LABELS: Record<string, string> = {
  INCLUDED_USAGE_PERIOD_DAILY: "day",
  INCLUDED_USAGE_PERIOD_WEEKLY: "wk",
  INCLUDED_USAGE_PERIOD_MONTHLY: "mo",
};

/**
 * Parse DashboardService `GetCurrentPeriodUsage` (+ optional `GetPlanInfo`),
 * Connect JSON encoding: int64 as strings, camelCase fields, defaults omitted.
 * `*PercentUsed` fields are already percentages (0–100).
 */
export function parseUsage(usage: unknown, planInfo?: unknown, fetchedAt = new Date()): PlanSnapshot {
  if (!isObject(usage)) throw new Error("Cursor usage: unexpected response shape");
  const pu = isObject(usage.planUsage) ? usage.planUsage : {};
  const info = isObject(planInfo) && isObject(planInfo.planInfo) ? planInfo.planInfo : undefined;

  const resetsAt = toDate(info?.includedUsageResetsAt) ?? toDate(usage.billingCycleEnd);
  const label = PERIOD_LABELS[str(info?.includedUsagePeriod) ?? ""] ?? "cycle";

  const limit = num(pu.limit);
  const included = num(pu.includedSpend) ?? num(pu.totalSpend);
  const total = num(pu.totalPercentUsed) ?? (limit && included !== undefined ? (included / limit) * 100 : undefined);

  const windows: PlanWindow[] = [];
  // Usage tracking disabled / no plan data: report 0% rather than nothing when the
  // response is otherwise valid, so the user still sees the reset date.
  windows.push({ label, usedPct: clampPct(total ?? 0), resetsAt });

  const auto = num(pu.autoPercentUsed);
  const api = num(pu.apiPercentUsed);
  if (auto !== undefined && api !== undefined) {
    windows.push({ label: `${label} auto`, usedPct: clampPct(auto), resetsAt, detail: true });
    windows.push({ label: `${label} api`, usedPct: clampPct(api), resetsAt, detail: true });
  }

  const sl = isObject(usage.spendLimitUsage) ? usage.spendLimitUsage : {};
  const odLimit = num(sl.individualLimit) ?? num(sl.overallLimit);
  const odUsed = num(sl.individualUsed) ?? num(sl.overallUsed) ?? 0;
  if (odLimit && odLimit > 0) {
    windows.push({ label: "on-demand", usedPct: clampPct((odUsed / odLimit) * 100), resetsAt: toDate(usage.billingCycleEnd), detail: true });
  }

  return { plan: str(info?.planName), windows, fetchedAt, source: "endpoint" };
}

// ---------- credentials (read-only) ----------

type Cred = { kind: "apiKey" | "accessToken"; value: string; source: string };

const realKey = (k: string | undefined) => {
  const t = k?.trim();
  return t && !PLACEHOLDERS.has(t) ? t : undefined;
};

function tokenExpired(token: string): boolean {
  const exp = num(decodeJwtPayload(token)?.exp);
  return exp !== undefined && exp * 1000 <= Date.now() + 60_000;
}

function stateDbPath(): string {
  if (process.platform === "darwin") return join(homedir(), "Library/Application Support/Cursor/User/globalStorage/state.vscdb");
  if (process.platform === "win32") return join(process.env.APPDATA ?? "", "Cursor/User/globalStorage/state.vscdb");
  return join(homedir(), ".config/Cursor/User/globalStorage/state.vscdb");
}

async function readStateDbToken(): Promise<string | undefined> {
  const db = stateDbPath();
  if (!existsSync(db)) return;
  const out = await run("sqlite3", ["-readonly", db, "SELECT value FROM ItemTable WHERE key='cursorAuth/accessToken'"]);
  return out?.trim() || undefined;
}

/**
 * All credential candidates, in priority order. Lazy so we stop at the first that works.
 * An explicit CURSOR_API_KEY wins. Then the logins that already hold an access
 * token (no extra request), then pi's `cursor` key, which needs an exchange and
 * may not be a user API key at all.
 */
async function* candidates(env: AdapterEnv): AsyncGenerator<Cred> {
  const envKey = realKey(process.env.CURSOR_API_KEY);
  if (envKey) yield { kind: "apiKey", value: envKey, source: "CURSOR_API_KEY" };
  const agent = await keychainPassword("cursor-access-token", "cursor-user");
  if (agent && !tokenExpired(agent)) yield { kind: "accessToken", value: agent, source: "cursor-agent login" };
  const app = await readStateDbToken();
  if (app && !tokenExpired(app)) yield { kind: "accessToken", value: app, source: "Cursor app" };
  const piKey = realKey(await env.getPiApiKey(PI_PROVIDER).catch(() => undefined));
  if (piKey && piKey !== envKey) yield { kind: "apiKey", value: piKey, source: "pi auth (cursor)" };
}

/** Try the source that worked last time first, so a failing earlier source costs no request. */
let lastGoodSource: string | undefined;

async function orderedCandidates(env: AdapterEnv): Promise<Cred[]> {
  const all: Cred[] = [];
  for await (const c of candidates(env)) all.push(c);
  const i = all.findIndex((c) => c.source === lastGoodSource);
  if (i > 0) all.unshift(...all.splice(i, 1));
  return all;
}

// Access tokens minted from an API key, cached in memory only.
const exchanged = new Map<string, string>();

async function accessTokenFor(cred: Cred, signal: AbortSignal): Promise<string> {
  if (cred.kind === "accessToken") return cred.value;
  const cached = exchanged.get(cred.value);
  if (cached && !tokenExpired(cached)) return cached;
  const res = await fetchJson(`${BACKEND}/auth/exchange_user_api_key`, {
    method: "POST",
    signal,
    headers: { Authorization: `Bearer ${cred.value}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const token = isObject(res) ? str(res.accessToken) : undefined;
  if (!token) throw new Error("Cursor: API key exchange returned no access token");
  exchanged.set(cred.value, token);
  return token;
}

function rpc(method: string, token: string, signal: AbortSignal): Promise<unknown> {
  return fetchJson(`${BACKEND}/aiserver.v1.DashboardService/${method}`, {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "User-Agent": "pi-plan-limits",
    },
    body: "{}",
  });
}

// ---------- adapter ----------

export const cursorAdapter: PlanLimitsAdapter = {
  id: "cursor",
  displayName: "Cursor",
  piProviders: [PI_PROVIDER],

  async hasCredentials(env): Promise<CredentialCheck> {
    for await (const c of candidates(env)) return { ok: true, source: c.source };
    return { ok: false, reason: "no Cursor login found (set CURSOR_API_KEY, /login cursor, or log in to cursor-agent)" };
  },

  async account(env) {
    const [c] = await orderedCandidates(env);
    if (!c) return undefined;
    // Access tokens rotate; their subject names the account.
    return c.kind === "accessToken" ? (str(decodeJwtPayload(c.value)?.sub) ?? c.value) : c.value;
  },

  async fetch(signal, env) {
    let lastErr: unknown;
    for (const cred of await orderedCandidates(env)) {
      try {
        const token = await accessTokenFor(cred, signal);
        const [usage, planInfo] = await Promise.all([
          rpc("GetCurrentPeriodUsage", token, signal),
          rpc("GetPlanInfo", token, signal).catch(() => undefined),
        ]);
        lastGoodSource = cred.source;
        return { ...parseUsage(usage, planInfo), source: cred.source };
      } catch (err) {
        if (signal.aborted) throw err;
        lastErr = err;
      }
    }
    throw lastErr ?? new CredentialUnavailableError("no Cursor login found");
  },
};
