import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, cacheHitPct, parseRange, rangeStart, todayTotals } from "../src/usage/aggregate.ts";
import { formatCost, formatTodayStatus, formatTokens, formatUsageReport } from "../src/usage/format.ts";
import { recordFromMessage, recordsFromJsonl, type UsageRecord } from "../src/usage/records.ts";
import { distinctRoots, UsageScanner } from "../src/usage/scanner.ts";

const NOW = new Date(2026, 11, 6, 15, 30).getTime(); // Sun Dec 6 2026, 15:30 local

function assistant(at: number, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    id: Math.random().toString(16).slice(2, 10),
    timestamp: new Date(at).toISOString(),
    message: { role: "assistant", provider: "anthropic", model: "claude-x", usage, timestamp: at, ...extra },
  };
}

const u = (input: number, output: number, cost = 0, cacheRead = 0, cacheWrite = 0) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output, cost: { total: cost },
});

function rec(at: number, tokens: number, cost: number, model = "m", provider = "p"): UsageRecord {
  return { key: `${model}|${at}|${tokens}`, at, provider, model, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, cost, priced: cost > 0 };
}

const jsonl = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

test("records: assistant replies and usage entries, nothing else", () => {
  const text = jsonl(
    { type: "session", id: "s" },
    { type: "message", timestamp: "2026-12-06T10:00:00Z", message: { role: "user", content: "hi", usage: u(1, 1) } },
    assistant(NOW, u(10, 5, 0.5), { responseId: "r1" }),
    assistant(NOW, u(0, 0)), // zero tokens: ignored
    { type: "usage", id: "w1", kind: "cache_warm", timestamp: new Date(NOW).toISOString(), provider: "anthropic", model: "claude-x", usage: { cacheRead: 100, cost: { total: 0.01 } } },
    { type: "custom", customType: "plan-usage-report", data: { report: { usage: 1 } } },
  ) + '{"type":"message","usage": broken';
  const rs = recordsFromJsonl(text);
  assert.equal(rs.length, 2);
  assert.deepEqual([rs[0]!.input, rs[0]!.output, rs[0]!.cost, rs[0]!.priced], [10, 5, 0.5, true]);
  assert.equal(rs[1]!.cacheRead, 100);
  assert.notEqual(rs[0]!.key, rs[1]!.key);
});

test("records: missing cost is unpriced, not an error", () => {
  const r = recordFromMessage({ role: "assistant", provider: "cursor", model: "c", usage: { input: 3, output: 4 }, timestamp: NOW });
  assert.equal(r?.cost, 0);
  assert.equal(r?.priced, false);
});

test("scanner: dedupes forked copies, reads appends incrementally, keeps partial lines", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-usage-"));
  try {
    mkdirSync(join(root, "a"));
    mkdirSync(join(root, "b"));
    const reply = assistant(NOW - 60_000, u(100, 50, 1), { responseId: "same" });
    writeFileSync(join(root, "a", "s1.jsonl"), jsonl(reply));
    writeFileSync(join(root, "b", "fork.jsonl"), jsonl({ type: "session" }, reply)); // /fork copies entries
    const scanner = new UsageScanner(() => [root, join(root, "a")], () => NOW);
    await scanner.scan();
    assert.equal(scanner.records().length, 1);

    // A half-written line is held back until it is complete.
    const next = JSON.stringify(assistant(NOW, u(1, 1, 0.1), { responseId: "r2" }));
    appendFileSync(join(root, "a", "s1.jsonl"), next.slice(0, 20));
    await scanner.scan();
    assert.equal(scanner.records().length, 1);
    appendFileSync(join(root, "a", "s1.jsonl"), `${next.slice(20)}\n`);
    await scanner.scan();
    assert.equal(scanner.records().length, 2);

    // A live record counts once, before and after it reaches disk.
    const live = recordFromMessage(assistant(NOW + 1, u(7, 7, 0.2), { responseId: "r3" }).message)!;
    scanner.addLive(live);
    assert.equal(scanner.records().length, 3);
    appendFileSync(join(root, "a", "s1.jsonl"), jsonl(assistant(NOW + 1, u(7, 7, 0.2), { responseId: "r3" })));
    await scanner.scan();
    assert.equal(scanner.records().length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("distinctRoots drops nested and duplicate roots", () => {
  assert.deepEqual(distinctRoots(["/x/sessions", "/x/sessions/cwd", undefined, "/x/sessions/", "/y"]), ["/x/sessions", "/y"]);
});

test("ranges are calendar days ending today", () => {
  assert.equal(rangeStart("today", NOW), new Date(2026, 11, 6).getTime());
  assert.equal(rangeStart("7d", NOW), new Date(2026, 10, 30).getTime());
  assert.equal(parseRange(""), "7d");
  assert.equal(parseRange("month"), "30d");
  assert.equal(parseRange("TODAY"), "today");
  assert.equal(parseRange("nonsense"), "7d");
});

test("buildReport: totals, buckets and model order", () => {
  const records = [
    rec(new Date(2026, 11, 6, 9).getTime(), 1_000, 1, "big"),
    rec(new Date(2026, 11, 6, 14).getTime(), 500, 0.5, "small"),
    rec(new Date(2026, 11, 1, 12).getTime(), 2_000, 0, "big"),
    rec(new Date(2026, 10, 29, 12).getTime(), 9_999, 9, "old"), // outside 7d
  ];
  const week = buildReport(records, "7d", NOW);
  assert.equal(week.unit, "day");
  assert.equal(week.buckets.length, 7);
  assert.equal(week.totals.tokens, 3_500);
  assert.equal(week.totals.unpriced, 1);
  assert.equal(week.buckets[1]!.totals.tokens, 2_000); // Tue Dec 1
  assert.equal(week.buckets[6]!.totals.tokens, 1_500); // today
  assert.deepEqual(week.models.map((m) => m.model), ["big", "small"]);

  const today = buildReport(records, "today", NOW);
  assert.equal(today.unit, "hour");
  assert.equal(today.buckets.length, 24);
  assert.equal(today.buckets[9]!.totals.tokens, 1_000);
  assert.equal(today.buckets[14]!.totals.tokens, 500);

  const quarter = buildReport(records, "90d", NOW);
  assert.equal(quarter.unit, "week");
  assert.equal(quarter.buckets.length, 13);
  assert.equal(quarter.totals.tokens, 13_499);
});

test("todayTotals and cache hit rate", () => {
  const t = todayTotals([rec(NOW - 3_600_000, 10, 0.1), rec(NOW - 24 * 3_600_000, 99, 1)], NOW);
  assert.equal(t.tokens, 10);
  assert.equal(t.calls, 1);
  assert.equal(cacheHitPct({ ...t, input: 10, cacheRead: 90, cacheWrite: 0 }), 90);
  assert.equal(cacheHitPct({ ...t, input: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
});

test("number formatting", () => {
  assert.deepEqual(
    [0, 834, 1_000, 12_345, 99_960, 123_456, 999_600, 1_240_000, 1_000_000, 12_400_000, 1_200_000_000].map(formatTokens),
    ["0", "834", "1k", "12.3k", "100k", "123k", "1M", "1.24M", "1M", "12.4M", "1.2B"],
  );
  assert.deepEqual([0, 0.004, 9.8, 1234.4].map(formatCost), ["$0", "<$0.01", "$9.80", "$1,234"]);
});

test("footer status", () => {
  const t = todayTotals([rec(NOW - 1000, 1_240_000, 9.8)], NOW);
  assert.equal(formatTodayStatus(t), "today 1.24M tok · $9.80");
  assert.equal(formatTodayStatus(todayTotals([], NOW)), "");
  assert.equal(formatTodayStatus(todayTotals([rec(NOW - 1000, 5, 0)], NOW)), "today 5 tok");
});

test("report text", () => {
  const records = [
    rec(new Date(2026, 11, 6, 9).getTime(), 1_000_000, 4, "claude-x", "anthropic"),
    rec(new Date(2026, 11, 5, 9).getTime(), 3_000_000, 0, "composer", "cursor"),
  ];
  const text = formatUsageReport(buildReport(records, "7d", NOW));
  assert.match(text, /^last 7 days · Nov 30 – Dec 6/);
  assert.match(text, /4M tokens {3}≈ \$4\.00 API cost {3}0% cache hits {3}2 calls/);
  assert.match(text, /Sun 6 {3}━{7}─{13} {2}1M {2}\$4\.00 {2}today/);
  assert.match(text, /Mon 30 {2}─{20}\n/); // empty day: track only
  assert.match(text, /composer {2}cursor {5}3M {6}— {2}━{8}─{2} {2}75%/);
  assert.match(text, /1 call has no price/);
  assert.match(formatUsageReport(buildReport([], "today", NOW)), /No usage recorded today\./);
});
