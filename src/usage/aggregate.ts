// Group usage records into a report. Pure; plain numbers so a report can be stored as JSON.
import { recordTokens, type UsageRecord } from "./records.ts";

export type RangeId = "today" | "7d" | "30d" | "90d";
export const RANGES: readonly RangeId[] = ["today", "7d", "30d", "90d"];
export const DEFAULT_RANGE: RangeId = "7d";

export interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  cost: number;
  /** Model calls counted. */
  calls: number;
  /** Calls pi had no price for. */
  unpriced: number;
}

export const emptyTotals = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, calls: 0, unpriced: 0 });

export function addRecord(t: Totals, r: UsageRecord): void {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.tokens += recordTokens(r);
  t.cost += r.cost;
  t.calls += 1;
  if (!r.priced) t.unpriced += 1;
}

/** Share of prompt tokens served from cache, 0–100. Undefined with no prompt tokens. */
export function cacheHitPct(t: Totals): number | undefined {
  const prompt = t.input + t.cacheRead + t.cacheWrite;
  return prompt > 0 ? (t.cacheRead / prompt) * 100 : undefined;
}

export type BucketUnit = "hour" | "day" | "week";

export interface Bucket {
  /** Epoch ms, local time. */
  start: number;
  totals: Totals;
}

export interface ModelRow {
  provider: string;
  model: string;
  totals: Totals;
}

export interface UsageReport {
  range: RangeId;
  /** Epoch ms: start of the range (local midnight) and when the report was built. */
  from: number;
  to: number;
  unit: BucketUnit;
  totals: Totals;
  buckets: Bucket[];
  /** Most tokens first. */
  models: ModelRow[];
}

/** `/usage` argument → range. Unknown words fall back to the default. */
export function parseRange(args: string): RangeId {
  const word = args.trim().toLowerCase().split(/\s+/)[0] ?? "";
  const aliases: Record<string, RangeId> = {
    today: "today", day: "today", "1d": "today", "24h": "today",
    "7d": "7d", week: "7d", w: "7d", "7": "7d",
    "30d": "30d", month: "30d", m: "30d", "30": "30d",
    "90d": "90d", quarter: "90d", "90": "90d",
  };
  return aliases[word] ?? DEFAULT_RANGE;
}

const localMidnight = (t: number): number => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** Shift by whole calendar days, safe across DST changes. */
const addDays = (t: number, n: number): number => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours()).getTime();
};

const RANGE_DAYS: Record<RangeId, number> = { today: 1, "7d": 7, "30d": 30, "90d": 90 };

/** Ranges are calendar days ending today: "7d" is today and the 6 days before. */
export function rangeStart(range: RangeId, now: number): number {
  return addDays(localMidnight(now), -(RANGE_DAYS[range] - 1));
}

function bucketStarts(range: RangeId, from: number, now: number): { unit: BucketUnit; starts: number[] } {
  const starts: number[] = [];
  if (range === "today") {
    const d = new Date(from);
    for (let h = 0; h < 24; h++) starts.push(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime());
    return { unit: "hour", starts };
  }
  const step = range === "90d" ? 7 : 1;
  for (let t = from; t <= now; t = addDays(t, step)) starts.push(t);
  return { unit: step === 7 ? "week" : "day", starts };
}

export function buildReport(records: UsageRecord[], range: RangeId, now: number = Date.now()): UsageReport {
  const from = rangeStart(range, now);
  const { unit, starts } = bucketStarts(range, from, now);
  const buckets: Bucket[] = starts.map((start) => ({ start, totals: emptyTotals() }));
  const totals = emptyTotals();
  const models = new Map<string, ModelRow>();

  for (const r of records) {
    if (r.at < from || r.at > now) continue;
    addRecord(totals, r);
    const key = `${r.provider}\u0000${r.model}`;
    let row = models.get(key);
    if (!row) models.set(key, (row = { provider: r.provider, model: r.model, totals: emptyTotals() }));
    addRecord(row.totals, r);
    // Last bucket whose start is <= r.at.
    let i = buckets.length - 1;
    while (i > 0 && buckets[i]!.start > r.at) i--;
    addRecord(buckets[i]!.totals, r);
  }

  const sorted = [...models.values()].sort((a, b) => b.totals.tokens - a.totals.tokens || b.totals.cost - a.totals.cost);
  return { range, from, to: now, unit, totals, buckets, models: sorted };
}

/** Totals since local midnight, for the footer. */
export function todayTotals(records: UsageRecord[], now: number = Date.now()): Totals {
  const from = localMidnight(now);
  const t = emptyTotals();
  for (const r of records) if (r.at >= from && r.at <= now) addRecord(t, r);
  return t;
}
