import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SnapshotCache } from "../src/core/cache.ts";
import { FileStore, sharedKey } from "../src/core/shared.ts";
import { HttpError, type AdapterEnv, type PlanLimitsAdapter, type PlanSnapshot } from "../src/core/types.ts";

const env: AdapterEnv = { getPiApiKey: async () => undefined };
const SECRET = "sk-ant-oat01-super-secret-token";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pl-shared-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fake adapter: counts fetches, account secret configurable. */
type FakeAdapter = PlanLimitsAdapter & { calls: number };
function adapter(fetchImpl: (n: number) => Promise<PlanSnapshot>, account: () => string | undefined = () => SECRET): FakeAdapter {
  const a: FakeAdapter = {
    id: "fake",
    displayName: "Fake",
    piProviders: ["fake"],
    calls: 0,
    hasCredentials: async () => ({ ok: true as const, source: "test" }),
    account: async () => account(),
    fetch: async () => fetchImpl(++a.calls),
  };
  return a;
}

const snapAt = (pct: number, at: number): PlanSnapshot => ({
  windows: [{ label: "5h", usedPct: pct, resetsAt: new Date(at + 3_600_000) }],
  fetchedAt: new Date(at),
  plan: "Max",
});

/** Two pi processes: two caches over one directory, one clock. */
function twoProcesses(t: TestContext, policy = {}) {
  const dir = tempDir(t);
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const mk = () => new SnapshotCache({ lockWaitMs: 50, ...policy }, now, new FileStore(dir, now));
  return { dir, clock, a: mk(), b: mk() };
}

test("shared: a second process uses the first one's fresh snapshot, no request", async (t) => {
  const { clock, a, b } = twoProcesses(t);
  const ad = adapter(async () => snapAt(42, clock.t));
  assert.equal(await a.refresh(ad, env), "fetched");
  clock.t += 60_000;
  assert.equal(await b.refresh(ad, env), "fresh");
  assert.equal(ad.calls, 1);
  assert.equal(b.get("fake").snapshot?.windows[0]?.usedPct, 42);
  assert.equal(b.get("fake").snapshot?.windows[0]?.resetsAt?.getTime(), 1_000_000 + 3_600_000);
  assert.equal(b.get("fake").snapshot?.plan, "Max");
});

test("shared: N processes make one request per TTL", async (t) => {
  const dir = tempDir(t);
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const caches = Array.from({ length: 10 }, () => new SnapshotCache({ lockWaitMs: 50 }, now, new FileStore(dir, now)));
  const ad = adapter(async () => snapAt(10, clock.t));
  for (let minute = 0; minute < 15; minute++) {
    for (const c of caches) await c.refresh(ad, env);
    clock.t += 60_000;
  }
  assert.equal(ad.calls, 3); // minutes 0, 5, 10
});

test("shared: a 429 in one process backs off every process", async (t) => {
  const { clock, a, b } = twoProcesses(t, { rateLimitBackoffMs: 600_000 });
  const ad = adapter(async () => {
    throw new HttpError(429, "api.example.com: HTTP 429", 60_000);
  });
  assert.equal(await a.refresh(ad, env), "failed");
  assert.equal(ad.calls, 1);
  clock.t += 5 * 60_000;
  assert.equal(await b.refresh(ad, env), "backoff");
  assert.equal(await b.refresh(ad, env, { force: true }), "backoff");
  assert.equal(ad.calls, 1);
  assert.equal(b.get("fake").error, "rate limited by provider");
  clock.t += 6 * 60_000; // past the 10 min backoff
  await b.refresh(ad, env);
  assert.equal(ad.calls, 2);
  // Shared failure count: the second 429 backs off twice as long (20 min).
  assert.equal(b.get("fake").backoffUntil, clock.t + 20 * 60_000);
});

test("shared: another account's snapshot is never used", async (t) => {
  const { clock, a, b } = twoProcesses(t);
  let who = "account-1";
  const ad = adapter(async () => snapAt(who === "account-1" ? 11 : 22, clock.t), () => who);
  await a.refresh(ad, env);
  who = "account-2";
  assert.equal(await b.refresh(ad, env), "fetched");
  assert.equal(ad.calls, 2);
  assert.equal(b.get("fake").snapshot?.windows[0]?.usedPct, 22);
});

test("shared: while another process holds the lock, wait for its result", async (t) => {
  const { dir, clock, a } = twoProcesses(t);
  const store = new FileStore(dir, () => clock.t);
  const key = sharedKey("fake", SECRET);
  const release = store.lock(key)!;
  assert.ok(release);
  const ad = adapter(async () => snapAt(1, clock.t));
  // The holder writes its result while we wait.
  setTimeout(() => store.write(key, { snapshot: snapAt(33, clock.t), failures: 0, updatedAt: clock.t + 1 }), 10);
  assert.equal(await a.refresh(ad, env), "fresh");
  assert.equal(ad.calls, 0);
  assert.equal(a.get("fake").snapshot?.windows[0]?.usedPct, 33);
  release();
});

test("shared: a lock the holder never releases: busy, then taken over after 30 s", async (t) => {
  const { dir, clock, a } = twoProcesses(t);
  const store = new FileStore(dir, () => clock.t);
  const key = sharedKey("fake", SECRET);
  assert.ok(store.lock(key)); // crashed holder: never released
  const ad = adapter(async () => snapAt(5, clock.t));
  assert.equal(await a.refresh(ad, env), "busy");
  assert.equal(ad.calls, 0);
  clock.t += 31_000;
  assert.equal(await a.refresh(ad, env), "fetched");
  assert.equal(ad.calls, 1);
  assert.equal(readdirSync(dir).some((f) => f.endsWith(".lock")), false);
});

test("shared: a lock file without a time falls back to its mtime", async (t) => {
  const { dir, clock, a } = twoProcesses(t);
  const key = sharedKey("fake", SECRET);
  const lock = join(dir, `${key}.lock`);
  writeFileSync(lock, "garbage");
  const ad = adapter(async () => snapAt(5, clock.t));
  clock.t = Date.now(); // mtime is real time
  assert.equal(await a.refresh(ad, env), "busy");
  const old = (Date.now() - 31_000) / 1000;
  utimesSync(lock, old, old);
  assert.equal(await a.refresh(ad, env), "fetched");
});

test("shared: corrupt file, missing or read-only directory fall back to memory", async (t) => {
  const dir = tempDir(t);
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  writeFileSync(join(dir, `${sharedKey("fake", SECRET)}.json`), "{not json");
  const ad = adapter(async () => snapAt(7, clock.t));
  const corrupt = new SnapshotCache({}, now, new FileStore(dir, now));
  assert.equal(await corrupt.refresh(ad, env), "fetched");
  assert.equal(await corrupt.refresh(ad, env), "fresh");

  const missing = new SnapshotCache({}, now, new FileStore(join(dir, "a/file/as/dir"), now));
  writeFileSync(join(dir, "a"), "x"); // a path that can never be a directory
  assert.equal(await missing.refresh(ad, env), "fetched");

  if (process.getuid?.() !== 0) {
    const ro = join(dir, "ro");
    const roCache = new SnapshotCache({}, now, new FileStore(ro, now));
    await roCache.refresh(ad, env); // creates it
    chmodSync(ro, 0o500);
    try {
      clock.t += 10 * 60_000;
      const before = ad.calls;
      assert.equal(await new SnapshotCache({}, now, new FileStore(ro, now)).refresh(ad, env), "fetched");
      assert.equal(ad.calls, before + 1);
    } finally {
      chmodSync(ro, 0o700);
    }
  }
});

test("shared: files hold no token, only a short hash", async (t) => {
  const { dir, clock, a } = twoProcesses(t);
  await a.refresh(adapter(async () => snapAt(3, clock.t)), env);
  const files = readdirSync(dir);
  assert.deepEqual(files, [`${sharedKey("fake", SECRET)}.json`]);
  assert.match(files[0]!, /^fake-[0-9a-f]{16}\.json$/);
  for (const f of files) assert.doesNotMatch(readFileSync(join(dir, f), "utf8"), /super-secret|sk-ant/);
});

test("shared: free snapshots are shared, without clearing another process's backoff", async (t) => {
  const { dir, clock, a, b } = twoProcesses(t);
  const failing = adapter(async () => {
    throw new HttpError(429, "x: HTTP 429");
  });
  await a.refresh(failing, env);
  b.put("fake", snapAt(55, clock.t + 1000));
  clock.t += 2000;
  await b.share(failing, env);
  // A third process picks up the free snapshot without a request...
  const c = new SnapshotCache({}, () => clock.t, new FileStore(dir, () => clock.t));
  await c.load(failing, env);
  assert.equal(c.get("fake").snapshot?.windows[0]?.usedPct, 55);
  // ...and the 429 backoff written by the first process is still in force.
  const entry = new FileStore(dir).read(sharedKey("fake", SECRET));
  assert.ok((entry?.backoffUntil ?? 0) > clock.t);
  clock.t += 6 * 60_000; // free snapshot now stale, backoff (10 min) still running
  assert.equal(await c.refresh(failing, env), "backoff");
  assert.equal(failing.calls, 1);
});

test("shared: without a store, behaviour is unchanged", async () => {
  let t = 0;
  const cache = new SnapshotCache({ ttlMs: 1000 }, () => t);
  const ad = adapter(async () => snapAt(1, t));
  assert.equal(await cache.refresh(ad, env), "fetched");
  assert.equal(await cache.refresh(ad, env), "fresh");
  t = 2000;
  assert.equal(await cache.refresh(ad, env), "fetched");
});
