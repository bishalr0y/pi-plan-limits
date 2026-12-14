// Provider-agnostic types. No pi imports in src/core or src/adapters, so the
// fetch layer can later be reused by a CLI or a Rex pane.

export interface PlanWindow {
  /** Short label for the footer: "5h", "7d", "7d Opus", "wk", ... */
  label: string;
  /** 0–100. */
  usedPct: number;
  /** Absolute amounts, e.g. 2084 of 8000 credits. Shown next to the % in /plan-limits, never in the footer. */
  quantity?: { used: number; total: number; unit: string };
  resetsAt?: Date;
  /** Shown only in /plan-limits, not in the footer. */
  detail?: boolean;
}

export interface PlanSnapshot {
  /** "Max 20x", "Pro", ... */
  plan?: string;
  windows: PlanWindow[];
  fetchedAt: Date;
  /** Where the numbers came from, e.g. "endpoint", "passive". */
  source?: string;
}

export type CredentialCheck = { ok: true; source: string } | { ok: false; reason: string };

/**
 * Host services an adapter may use. The pi glue implements this; a CLI could
 * implement it too. Adapters never get tokens from anywhere else than their
 * own sources or this env.
 */
export interface AdapterEnv {
  /** Resolve an API key / OAuth access token pi holds for a pi provider ID. */
  getPiApiKey(piProvider: string): Promise<string | undefined>;
  /**
   * The raw credential pi stored for a provider (its `auth.json` entry), read
   * only. For logins whose request key differs from the account token, e.g.
   * GitHub Copilot, where the API key is a short-lived session token and the
   * GitHub OAuth token sits in `refresh`.
   */
  readPiCredential?(piProvider: string): Promise<Record<string, unknown> | undefined>;
}

export interface PlanLimitsAdapter {
  id: string;
  /** Human-readable name for /plan-limits. */
  displayName: string;
  /** pi provider IDs this adapter serves. */
  piProviders: string[];
  hasCredentials(env: AdapterEnv): Promise<CredentialCheck>;
  /**
   * Something that identifies the account the next fetch would use (a token
   * or account ID). Only ever hashed, never stored; it keeps different
   * accounts apart in the cache shared between pi processes. Without it all
   * logins of this adapter share one entry.
   */
  account?(env: AdapterEnv): Promise<string | undefined>;
  fetch(signal: AbortSignal, env: AdapterEnv): Promise<PlanSnapshot>;
  /**
   * Optional free data source: inspect a finished assistant message from one
   * of `piProviders` and return a snapshot if it carries usage data.
   */
  fromAssistantMessage?(message: unknown): PlanSnapshot | undefined;
}

/** Thrown by adapters when a request fails with an HTTP status. Never contains tokens. */
export class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Credentials exist but cannot be used right now (e.g. expired, waiting for the CLI to renew). */
export class CredentialUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialUnavailableError";
  }
}
