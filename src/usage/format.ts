// Text for /usage and the footer. Pure: colours go through Paint, like core/format.ts.
import type { Tone } from "../core/format.ts";
import { cacheHitPct, type Bucket, type RangeId, type Totals, type UsageReport } from "./aggregate.ts";

/** Heat levels for bars and sparklines, low to high. */
export type HeatTone = "heat1" | "heat2" | "heat3" | "heat4";
/** One colour per model row. */
export type SeriesTone = `series${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7}`;
/** Usage tones on top of the plan-limits ones. The host maps them to its theme. */
export type UsageTone =
  | Tone
  | "heading"
  | "tokens"
  | "cost"
  | "cache"
  | "calls"
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | HeatTone
  | SeriesTone;
export type Paint = (tone: UsageTone, text: string) => string;
const plain: Paint = (_t, text) => text;

const SERIES_COUNT = 8;
const series = (i: number): SeriesTone => `series${i % SERIES_COUNT}` as SeriesTone;

/** Share of the maximum → heat level. */
function heat(value: number, max: number): HeatTone {
  const r = max > 0 ? value / max : 0;
  if (r > 0.75) return "heat4";
  if (r > 0.5) return "heat3";
  if (r > 0.25) return "heat2";
  return "heat1";
}

/** Fixed decimals without trailing zeros: 1.20 → "1.2", 1.00 → "1". */
const short = (n: number, digits: number) => String(Number(n.toFixed(digits)));

/** 834 · 12.3k · 123k · 1.24M · 12.4M · 1.2B */
export function formatTokens(n: number): string {
  const v = Math.round(n);
  if (v < 1_000) return String(v);
  if (v < 99_950) return `${short(v / 1_000, 1)}k`;
  if (v < 999_500) return `${Math.round(v / 1_000)}k`;
  if (v < 9_995_000) return `${short(v / 1_000_000, 2)}M`;
  if (v < 999_950_000) return `${short(v / 1_000_000, 1)}M`;
  return `${short(v / 1_000_000_000, 1)}B`;
}

/** $0 · <$0.01 · $9.80 · $1,234 */
export function formatCost(usd: number): string {
  if (usd <= 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  if (usd < 1_000) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

/** Cost of a group; "—" when nothing in it had a price, so 0 is not mistaken for free. */
const costOf = (t: Totals): string => (t.cost <= 0 && t.unpriced > 0 ? "—" : formatCost(t.cost));

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthDay = (d: Date) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;

const RANGE_TITLE: Record<RangeId, string> = {
  today: "today",
  "7d": "last 7 days",
  "30d": "last 30 days",
  "90d": "last 90 days",
};

/** Footer: `today 1.24M tok · $9.80`. Empty when nothing ran today. */
export function formatTodayStatus(t: Totals, paint: Paint = plain): string {
  if (t.calls === 0) return "";
  let text = `${paint("dim", "today")} ${paint("tokens", formatTokens(t.tokens))} ${paint("dim", "tok")}`;
  if (t.cost > 0) text += `${paint("dim", " · ")}${paint("cost", formatCost(t.cost))}`;
  return text;
}

/** Bar on a dim track, coloured by `tone` (default: heat of value/max). */
function meter(value: number, max: number, cells: number, paint: Paint, tone: UsageTone = heat(value, max)): string {
  const ratio = max > 0 ? value / max : 0;
  let n = Math.round(ratio * cells);
  if (value > 0 && n === 0) n = 1;
  return paint(tone, "━".repeat(n)) + paint("dim", "─".repeat(cells - n));
}

const SPARKS = "▁▂▃▄▅▆▇█";

/** One block per bucket (width `cells` each); empty buckets dim. */
function sparkline(values: number[], cells: number, paint: Paint): string {
  const max = Math.max(...values, 0);
  return values
    .map((v) => {
      if (v <= 0 || max <= 0) return paint("dim", "▁".repeat(cells));
      const i = Math.max(1, Math.round((v / max) * (SPARKS.length - 1)));
      return paint(heat(v, max), SPARKS[i]!.repeat(cells));
    })
    .join("");
}

/** Place labels at character positions on one line. */
function axis(width: number, labels: Array<[number, string]>): string {
  const chars = Array<string>(width).fill(" ");
  for (const [pos, label] of labels) {
    const at = Math.max(0, Math.min(pos, width - label.length));
    for (let i = 0; i < label.length; i++) chars[at + i] = label[i]!;
  }
  return chars.join("").trimEnd();
}

function bucketLabel(b: Bucket, unit: UsageReport["unit"]): string {
  const d = new Date(b.start);
  if (unit === "hour") return `${String(d.getHours()).padStart(2, "0")}:00`;
  if (unit === "week") return monthDay(d);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()}`;
}

function busiest(r: UsageReport, paint: Paint): string | undefined {
  const top = r.buckets.reduce<Bucket | undefined>((best, b) => (!best || b.totals.tokens > best.totals.tokens ? b : best), undefined);
  if (!top || top.totals.tokens <= 0) return undefined;
  const d = new Date(top.start);
  const when = r.unit === "hour"
    ? `${bucketLabel(top, "hour")}–${String((d.getHours() + 1) % 24).padStart(2, "0")}:00`
    : `${WEEKDAYS[d.getDay()]} ${monthDay(d)}`;
  const dot = paint("dim", " · ");
  return `${paint("dim", "busiest")} ${paint("muted", when)}${dot}${paint("tokens", formatTokens(top.totals.tokens))} ${paint("dim", "tokens")}${dot}${paint("cost", costOf(top.totals))}`;
}

const SPARK_CELLS = 2;
const ROW_BAR = 20;
const SHARE_BAR = 10;
const MAX_MODELS = 8;

function trendLines(r: UsageReport, paint: Paint): string[] {
  const lines: string[] = [];
  if (r.unit === "hour" || r.range === "30d") {
    // Too many buckets for rows: a sparkline with an axis.
    lines.push(paint("heading", r.unit === "hour" ? "By hour" : "By day"));
    const values = r.buckets.map((b) => b.totals.tokens);
    const width = values.length * SPARK_CELLS;
    lines.push(`  ${sparkline(values, SPARK_CELLS, paint)}`);
    const labels: Array<[number, string]> = r.unit === "hour"
      ? [[0, "00"], [6 * SPARK_CELLS, "06"], [12 * SPARK_CELLS, "12"], [18 * SPARK_CELLS, "18"], [width, "24"]]
      : [[0, monthDay(new Date(r.from))], [width, "today"]];
    lines.push(`  ${paint("dim", axis(width, labels))}`);
    const peak = busiest(r, paint);
    if (peak) lines.push(`  ${peak}`);
    return lines;
  }

  lines.push(paint("heading", r.unit === "week" ? "By week" : "By day"));
  const max = Math.max(...r.buckets.map((b) => b.totals.tokens), 0);
  const labels = r.buckets.map((b) => bucketLabel(b, r.unit));
  const lw = Math.max(...labels.map((l) => l.length));
  // Empty buckets show only the track.
  const tokens = r.buckets.map((b) => (b.totals.calls ? formatTokens(b.totals.tokens) : ""));
  const tw = Math.max(...tokens.map((t) => t.length));
  const costs = r.buckets.map((b) => (b.totals.calls ? costOf(b.totals) : ""));
  const cw = Math.max(...costs.map((c) => c.length));
  r.buckets.forEach((b, i) => {
    const last = i === r.buckets.length - 1;
    const empty = b.totals.calls === 0;
    const row = [paint(last ? "accent" : "muted", labels[i]!.padEnd(lw)), meter(b.totals.tokens, max, ROW_BAR, paint)];
    if (!empty || last) row.push(paint("tokens", tokens[i]!.padStart(tw)), paint("cost", costs[i]!.padStart(cw)));
    if (last) row.push(paint("dim", r.unit === "week" ? "this week" : "today"));
    lines.push(`  ${row.join("  ")}`);
  });
  return lines;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function modelLines(r: UsageReport, paint: Paint): string[] {
  const lines = [paint("heading", "By model")];
  const shown = r.models.slice(0, MAX_MODELS);
  const names = shown.map((m) => clip(m.model, 28));
  const providers = shown.map((m) => clip(m.provider, 18));
  const tokens = shown.map((m) => formatTokens(m.totals.tokens));
  const costs = shown.map((m) => costOf(m.totals));
  const nw = Math.max(...names.map((s) => s.length));
  const pw = Math.max(...providers.map((s) => s.length));
  const tw = Math.max(...tokens.map((s) => s.length));
  const cw = Math.max(...costs.map((s) => s.length));
  // Share by tokens: cost is missing for unpriced models.
  const total = r.totals.tokens;
  shown.forEach((m, i) => {
    const value = m.totals.tokens;
    const pct = total > 0 ? Math.round((value / total) * 100) : 0;
    const row = [
      paint(series(i), names[i]!.padEnd(nw)),
      paint("dim", providers[i]!.padEnd(pw)),
      paint("tokens", tokens[i]!.padStart(tw)),
      paint("cost", costs[i]!.padStart(cw)),
      `${meter(value, total, SHARE_BAR, paint, series(i))} ${paint(series(i), `${pct}%`.padStart(4))}`,
    ];
    lines.push(`  ${row.join("  ")}`);
  });
  const rest = r.models.slice(MAX_MODELS);
  if (rest.length) {
    const tok = rest.reduce((s, m) => s + m.totals.tokens, 0);
    const usd = rest.reduce((s, m) => s + m.totals.cost, 0);
    lines.push(`  ${paint("dim", `+${rest.length} more · ${formatTokens(tok)} tokens · ${formatCost(usd)}`)}`);
  }
  return lines;
}

/** The /usage report body (the caller adds the title). */
export function formatUsageReport(r: UsageReport, paint: Paint = plain): string {
  const to = new Date(r.to);
  const span = r.range === "today" ? monthDay(to) : `${monthDay(new Date(r.from))} – ${monthDay(to)}`;
  const head = `${paint("accent", RANGE_TITLE[r.range])} ${paint("dim", `· ${span}`)}`;
  const t = r.totals;
  if (t.calls === 0) return `${head}\n\n${paint("dim", `No usage recorded ${r.range === "today" ? "today" : `in the ${RANGE_TITLE[r.range]}`}.`)}`;

  const hit = cacheHitPct(t);
  const stat = (value: string, label: string, tone: UsageTone) => `${paint(tone, value)} ${paint("muted", label)}`;
  const summary = [
    stat(formatTokens(t.tokens), "tokens", "tokens"),
    stat(`≈ ${costOf(t)}`, "API cost", "cost"),
    ...(hit !== undefined ? [stat(`${Math.round(hit)}%`, "cache hits", "cache")] : []),
    stat(t.calls.toLocaleString("en-US"), t.calls === 1 ? "call" : "calls", "calls"),
  ].join(paint("dim", "   "));
  const part = (label: string, n: number, tone: UsageTone) => `${paint("dim", label)} ${paint(tone, formatTokens(n))}`;
  const split = [
    part("in", t.input, "input"),
    part("out", t.output, "output"),
    part("cache read", t.cacheRead, "cacheRead"),
    part("cache write", t.cacheWrite, "cacheWrite"),
  ].join(paint("dim", " · "));

  let note = "Cost is estimated at API prices, not your plan's bill.";
  if (t.unpriced) note += ` ${t.unpriced.toLocaleString("en-US")} call${t.unpriced === 1 ? " has" : "s have"} no price (—).`;

  return [head, "", summary, split, "", ...trendLines(r, paint), "", ...modelLines(r, paint), "", paint("dim", note)].join("\n");
}
