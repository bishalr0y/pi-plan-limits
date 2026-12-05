import { HttpError, CredentialUnavailableError, type AdapterEnv, type PlanLimitsAdapter, type PlanSnapshot } from "./types.ts";

export interface CachePolicy {
  /** Snapshots younger than this are served without a request. */
  ttlMs: number;
  /** TTL while the user is idle: background polls back off to this. */
  idleTtlMs: number;
  /** First backoff after a 429 without Retry-After; doubles per failure. */
  rateLimitBackoffMs: number;
  /** First backoff after other failures; doubles per failure. */
  errorBackoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_POLICY: CachePolicy = {
  ttlMs: 5 * 60_000,
  idleTtlMs: 20 * 60_000,
  rateLimitBackoffMs: 10 * 60_000,
  errorBackoffMs: 2 * 60_000,
  maxBackoffMs: 60 * 60_000,
};

export interface AdapterState {
  snapshot?: PlanSnapshot;
  /** The last attempt failed (snapshot, if any, is the last good one). */
  stale: boolean;
  /** Safe, token-free description of the last failure. */
  error?: string;
  /** No requests before this time. */
  backoffUntil?: number;
  failures: number;
  inflight?: Promise<void>;
}

export type RefreshResult = "fresh" | "fetched" | "failed" | "backoff";

/** No user activity for this long counts as idle. */
export const IDLE_AFTER_MS = 10 * 60_000;

export function isIdle(lastActivityMs: number, now: number = Date.now(), idleAfterMs: number = IDLE_AFTER_MS): boolean {
  return now - lastActivityMs >= idleAfterMs;
}

/** Per-adapter snapshot cache with stale-on-error and backoff. */
export class SnapshotCache {
  private readonly states = new Map<string, AdapterState>();
  private readonly policy: CachePolicy;
  private readonly now: () => number;

  constructor(policy: Partial<CachePolicy> = {}, now: () => number = Date.now) {
    this.policy = { ...DEFAULT_POLICY, ...policy };
    this.now = now;
  }

  get(id: string): AdapterState {
    let s = this.states.get(id);
    if (!s) {
      s = { stale: false, failures: 0 };
      this.states.set(id, s);
    }
    return s;
  }

  /** Accept a snapshot from a free source (e.g. message diagnostics). Ignores older data. */
  put(id: string, snapshot: PlanSnapshot): void {
    const s = this.get(id);
    if (s.snapshot && s.snapshot.fetchedAt > snapshot.fetchedAt) return;
    // Passive sources rarely know the plan name; keep the one we have.
    s.snapshot = snapshot.plan || !s.snapshot?.plan ? snapshot : { ...snapshot, plan: s.snapshot.plan };
    s.stale = false;
    s.error = undefined;
    s.failures = 0;
    s.backoffUntil = undefined;
  }

  isFresh(id: string, idle = false): boolean {
    const snap = this.get(id).snapshot;
    const ttl = idle ? Math.max(this.policy.ttlMs, this.policy.idleTtlMs) : this.policy.ttlMs;
    return !!snap && this.now() - snap.fetchedAt.getTime() < ttl;
  }

  /**
   * Fetch unless the cached snapshot is fresh (or `force`). Concurrent calls
   * share one request. Backoff is honoured even with `force`.
   */
  async refresh(
    adapter: PlanLimitsAdapter,
    env: AdapterEnv,
    opts: { force?: boolean; idle?: boolean; signal?: AbortSignal } = {},
  ): Promise<RefreshResult> {
    const s = this.get(adapter.id);
    if (s.inflight) {
      await s.inflight;
      return s.stale ? "failed" : "fetched";
    }
    if (!opts.force && this.isFresh(adapter.id, opts.idle)) return "fresh";
    if (s.backoffUntil && this.now() < s.backoffUntil) return "backoff";

    let result: RefreshResult = "fetched";
    s.inflight = (async () => {
      try {
        const snap = await adapter.fetch(opts.signal ?? new AbortController().signal, env);
        this.put(adapter.id, snap);
      } catch (err) {
        result = "failed";
        this.fail(s, err);
      }
    })();
    try {
      await s.inflight;
    } finally {
      s.inflight = undefined;
    }
    return result;
  }

  private fail(s: AdapterState, err: unknown): void {
    s.stale = true;
    s.failures += 1;
    const p = this.policy;
    const exp = (base: number) => Math.min(p.maxBackoffMs, base * 2 ** (s.failures - 1));
    if (err instanceof HttpError && err.status === 429) {
      s.error = "rate limited by provider";
      s.backoffUntil = this.now() + Math.min(p.maxBackoffMs, Math.max(err.retryAfterMs ?? 0, exp(p.rateLimitBackoffMs)));
    } else if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
      s.error = "credentials rejected (expired or revoked)";
      s.backoffUntil = this.now() + exp(p.errorBackoffMs);
    } else {
      s.error = err instanceof CredentialUnavailableError || err instanceof HttpError || err instanceof Error
        ? err.message
        : "unknown error";
      s.backoffUntil = this.now() + exp(p.errorBackoffMs);
    }
  }
}
