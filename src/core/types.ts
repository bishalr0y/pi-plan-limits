// Provider-agnostic types. No pi imports in src/core or src/adapters, so the
// fetch layer can later be reused by a CLI or a Rex pane.

export interface PlanWindow {
  /** Short label for the footer: "5h", "7d", "7d Opus", "wk", ... */
  label: string;
  /** 0–100. */
  usedPct: number;
  /** Optional absolute usage to display instead of the percentage. */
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
  /** Read the original GitHub OAuth token without resolving Copilot inference auth. */
  getPiCopilotOAuth?(): Promise<{ token: string; enterpriseUrl?: string } | undefined>;
}

export interface PlanLimitsAdapter {
  id: string;
  /** Human-readable name for /plan-limits. */
  displayName: string;
  /** pi provider IDs this adapter serves. */
  piProviders: string[];
  /** Show N/A instead of a missing, expired, or stale meter. */
  showUnavailableMeter?: boolean;
  hasCredentials(env: AdapterEnv): Promise<CredentialCheck>;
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
