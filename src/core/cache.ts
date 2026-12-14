import { appendFileSync } from "node:fs";
import { sharedKey, type SharedEntry, type SharedStore } from "./shared.ts";
import { HttpError, CredentialUnavailableError, type AdapterEnv, type PlanLimitsAdapter, type PlanSnapshot } from "./types.ts";

// Not unref'd: the wait is short (lockWaitMs) and must finish even when nothing else keeps Node running.
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** With PI_PLAN_LIMITS_DEBUG=<file>, one line per usage request is appended there. */
function logRequest(adapterId: string): void {
  const file = process.env.PI_PLAN_LIMITS_DEBUG;
  if (!file) return;
  try {
    appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${adapterId}\n`);
  } catch {
    // debugging aid only
  }
}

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
  /** How long to wait for another process's fetch before giving up. */
  lockWaitMs: number;
}

export const DEFAULT_POLICY: CachePolicy = {
  ttlMs: 5 * 60_000,
  idleTtlMs: 20 * 60_000,
  rateLimitBackoffMs: 10 * 60_000,
  errorBackoffMs: 2 * 60_000,
  maxBackoffMs: 60 * 60_000,
  lockWaitMs: 5_000,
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

/** `busy`: another process holds the fetch lock and did not finish in time. */
export type RefreshResult = "fresh" | "fetched" | "failed" | "backoff" | "busy";

/** No user activity for this long counts as idle. */
export const IDLE_AFTER_MS = 10 * 60_000;

export function isIdle(lastActivityMs: number, now: number = Date.now(), idleAfterMs: number = IDLE_AFTER_MS): boolean {
  return now - lastActivityMs >= idleAfterMs;
}

/** Per-adapter snapshot cache with stale-on-error and backoff, optionally shared between processes. */
export class SnapshotCache {
  private readonly states = new Map<string, AdapterState>();
  private readonly policy: CachePolicy;
  private readonly now: () => number;
  private readonly store?: SharedStore;

  constructor(policy: Partial<CachePolicy> = {}, now: () => number = Date.now, store?: SharedStore) {
    this.policy = { ...DEFAULT_POLICY, ...policy };
    this.now = now;
    this.store = store;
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

  /** Shared-store key for the account the adapter would use now, or undefined without a store. */
  private async keyFor(adapter: PlanLimitsAdapter, env: AdapterEnv): Promise<string | undefined> {
    if (!this.store) return undefined;
    const account = adapter.account ? await adapter.account(env).catch(() => undefined) : undefined;
    return sharedKey(adapter.id, account);
  }

  /** Take newer data and any backoff another process wrote. */
  private adopt(id: string, key: string): void {
    const e = this.store!.read(key);
    if (!e) return;
    const s = this.get(id);
    if (e.snapshot && (!s.snapshot || e.snapshot.fetchedAt > s.snapshot.fetchedAt)) {
      s.snapshot = e.snapshot.plan || !s.snapshot?.plan ? e.snapshot : { ...e.snapshot, plan: s.snapshot.plan };
      s.stale = false;
      s.error = undefined;
    }
    if (e.backoffUntil && e.backoffUntil > this.now() && e.backoffUntil > (s.backoffUntil ?? 0)) {
      s.backoffUntil = e.backoffUntil;
      s.failures = Math.max(s.failures, e.failures);
      s.error = e.error;
      s.stale = true;
    }
  }

  private publish(id: string, key: string, patch?: Partial<SharedEntry>): void {
    const s = this.get(id);
    this.store?.write(key, {
      snapshot: s.snapshot,
      failures: s.failures,
      backoffUntil: s.backoffUntil,
      error: s.error,
      updatedAt: this.now(),
      ...patch,
    });
  }

  /** Read whatever other processes stored, without a request. */
  async load(adapter: PlanLimitsAdapter, env: AdapterEnv): Promise<void> {
    const key = await this.keyFor(adapter, env);
    if (key) this.adopt(adapter.id, key);
  }

  /** Share a snapshot from a free source with other processes. Keeps their backoff. */
  async share(adapter: PlanLimitsAdapter, env: AdapterEnv): Promise<void> {
    const key = await this.keyFor(adapter, env);
    const snap = this.get(adapter.id).snapshot;
    if (!key || !snap) return;
    const e = this.store!.read(key);
    if (e?.snapshot && e.snapshot.fetchedAt >= snap.fetchedAt) return;
    this.store!.write(key, { failures: e?.failures ?? 0, backoffUntil: e?.backoffUntil, error: e?.error, snapshot: snap, updatedAt: this.now() });
  }

  /**
   * Fetch unless the cached snapshot is fresh (or `force`). Concurrent calls
   * share one request. Backoff is honoured even with `force`. With a shared
   * store, a fresh snapshot or a backoff from another process counts too,
   * and only the process holding the lock fetches.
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
      const key = await this.keyFor(adapter, env);
      let release: (() => void) | undefined;
      if (key) {
        this.adopt(adapter.id, key);
        if (s.backoffUntil && this.now() < s.backoffUntil) return void (result = "backoff");
        if (!opts.force && this.isFresh(adapter.id, opts.idle)) return void (result = "fresh");
        release = this.store!.lock(key);
        if (!release) {
          result = await this.waitForOther(adapter, key, opts.idle);
          return;
        }
        // Another process may have finished between our read and the lock.
        this.adopt(adapter.id, key);
        if (s.backoffUntil && this.now() < s.backoffUntil) {
          release();
          return void (result = "backoff");
        }
        if (!opts.force && this.isFresh(adapter.id, opts.idle)) {
          release();
          return void (result = "fresh");
        }
      }
      try {
        logRequest(adapter.id);
        const snap = await adapter.fetch(opts.signal ?? new AbortController().signal, env);
        this.put(adapter.id, snap);
      } catch (err) {
        result = "failed";
        this.fail(s, err);
      } finally {
        if (key) this.publish(adapter.id, key);
        release?.();
      }
    })();
    try {
      await s.inflight;
    } finally {
      s.inflight = undefined;
    }
    return result;
  }

  /** Another process is fetching: wait briefly for its result instead of asking too. */
  private async waitForOther(adapter: PlanLimitsAdapter, key: string, idle?: boolean): Promise<RefreshResult> {
    const before = this.store!.read(key)?.updatedAt ?? 0;
    // Counted in real waits, not the injected clock, so it always ends.
    const step = Math.max(1, Math.min(250, this.policy.lockWaitMs));
    for (let waited = 0; waited < this.policy.lockWaitMs; waited += step) {
      await sleep(step);
      const e = this.store!.read(key);
      if (e && e.updatedAt > before) {
        this.adopt(adapter.id, key);
        const s = this.get(adapter.id);
        if (s.backoffUntil && this.now() < s.backoffUntil) return "backoff";
        return this.isFresh(adapter.id, idle) || e.snapshot ? "fresh" : "busy";
      }
    }
    return "busy";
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
