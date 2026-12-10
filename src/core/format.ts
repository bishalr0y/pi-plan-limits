import type { PlanSnapshot, PlanWindow } from "./types.ts";

/** Usage levels by threshold. */
export type Level = "ok" | "warning" | "critical";
/** Every tone the formatter asks for. The host maps them to its theme. */
export type Tone = Level | "dim" | "muted" | "accent" | "title" | "strong";
/** Colouring hook so core stays free of pi's theme. */
export type Paint = (tone: Tone, text: string) => string;
const plain: Paint = (_t, text) => text;

export const WARNING_PCT = 70;
export const CRITICAL_PCT = 90;

export function levelFor(pct: number): Level {
  if (pct >= CRITICAL_PCT) return "critical";
  if (pct >= WARNING_PCT) return "warning";
  return "ok";
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Compact reset time: "45m", "2h10m" under a day, weekday under 6 days
 * (so it never names today's weekday for next week), else "Dec 12".
 */
export function formatResetShort(resetsAt: Date, now: Date = new Date()): string {
  const ms = resetsAt.getTime() - now.getTime();
  if (ms <= 0) return "now";
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, "0")}m`;
  }
  if (ms < 6 * 24 * 3_600_000) return WEEKDAYS[resetsAt.getDay()]!;
  return `${MONTHS[resetsAt.getMonth()]} ${resetsAt.getDate()}`;
}

/** Long relative duration: "2h 10m", "3d 4h". */
export function formatDuration(ms: number): string {
  if (ms <= 0) return "now";
  const mins = Math.ceil(ms / 60_000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Absolute local time: "Sat Dec 6 14:00". */
export function formatAbsolute(d: Date): string {
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${WEEKDAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()} ${hh}:${mm}`;
}

const fmtPct = (n: number): string => `${Math.round(n)}%`;
const quantityNumber = new Intl.NumberFormat("en-US");

function formatMeter(w: PlanWindow, pct: number): string {
  const q = w.quantity;
  return q ? `${quantityNumber.format(q.used)} / ${quantityNumber.format(q.total)} ${q.unit} used` : fmtPct(pct);
}

function meterUnavailable(windows: readonly PlanWindow[], stale: boolean | undefined, now: Date): boolean {
  return !!stale || !windows.some((w) => !w.resetsAt || w.resetsAt > now);
}

/**
 * A window whose reset time has passed no longer shows its old percentage:
 * the provider has reset it to 0 since the snapshot was taken.
 */
export function effectivePct(w: PlanWindow, now: Date): number {
  return w.resetsAt && w.resetsAt.getTime() <= now.getTime() ? 0 : w.usedPct;
}

/** Usage bar: filled cells in the level colour, the rest dim. */
export function bar(pct: number, cells: number, paint: Paint = plain): string {
  const filled = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  // Show at least one cell for any non-zero use, so 1% is visible.
  const n = pct > 0 && filled === 0 ? 1 : filled;
  return paint(levelFor(pct), "━".repeat(n)) + paint("dim", "─".repeat(cells - n));
}

const FOOTER_BAR_CELLS = 5;
const REPORT_BAR_CELLS = 20;

function windowShort(w: PlanWindow, now: Date, paint: Paint, bars: boolean): string {
  const pct = effectivePct(w, now);
  const level = levelFor(pct);
  const parts = [paint("muted", w.label)];
  if (bars) parts.push(bar(pct, FOOTER_BAR_CELLS, paint));
  parts.push(paint(level, formatMeter(w, pct)));
  if (w.resetsAt && w.resetsAt > now) parts.push(paint("dim", `↻${formatResetShort(w.resetsAt, now)}`));
  return parts.join(" ");
}

export interface StatusOptions {
  stale?: boolean;
  now?: Date;
  paint?: Paint;
  /** Provider name shown first, e.g. "Claude". */
  name?: string;
  /** Mini usage bars before each value. Default true. */
  bars?: boolean;
  showUnavailableMeter?: boolean;
}

/** Footer text: `Claude 5h ━━─── 34% ↻2h10m · 7d ━━━── 61% ↻Sat`. */
export function formatStatus(snap: PlanSnapshot | undefined, opts: StatusOptions = {}): string {
  const now = opts.now ?? new Date();
  const paint = opts.paint ?? plain;
  const bars = opts.bars ?? true;
  const windows = snap?.windows.filter((w) => !w.detail) ?? [];
  const prefix = opts.name ? `${paint("accent", opts.name)} ` : "";
  if (opts.showUnavailableMeter && meterUnavailable(windows, opts.stale, now)) return prefix + paint("muted", "N/A");
  if (windows.length === 0) return "";
  const text = prefix + windows.map((w) => windowShort(w, now, paint, bars)).join(paint("dim", " · "));
  return opts.stale ? `${text} ${paint("warning", "(stale)")}` : text;
}

export interface ReportEntry {
  name: string;
  snapshot?: PlanSnapshot;
  stale?: boolean;
  showUnavailableMeter?: boolean;
  /** Last error, or the reason credentials are missing. */
  note?: string;
  active?: boolean;
  /** No credentials for this provider on this machine. */
  missing?: boolean;
}

export interface ReportArgs {
  /** Skip the cache. */
  refresh: boolean;
  /** Include providers you are not logged in to. */
  all: boolean;
}

/** `/plan-limits [refresh] [all]`, in any order. */
export function parseReportArgs(args: string): ReportArgs {
  const words = new Set(args.trim().toLowerCase().split(/\s+/).filter(Boolean));
  return { refresh: words.has("refresh"), all: words.has("all") };
}

/**
 * Providers without credentials are hidden unless `all` is set. The active
 * provider always shows, so a missing login for the model you use is visible.
 */
export function visibleEntries(entries: ReportEntry[], all: boolean): { shown: ReportEntry[]; hidden: number } {
  if (all) return { shown: entries, hidden: 0 };
  const shown = entries.filter((e) => !e.missing || e.active);
  return { shown, hidden: entries.length - shown.length };
}

/** Footer line under the report when providers were hidden. */
export function hiddenHint(hidden: number): string | undefined {
  if (hidden <= 0) return undefined;
  return `${hidden} provider${hidden === 1 ? "" : "s"} not logged in · /plan-limits all to show`;
}

/** Multi-line report for /plan-limits. */
export function formatReport(entries: ReportEntry[], now: Date = new Date(), paint: Paint = plain): string {
  const blocks: string[] = [];
  for (const e of entries) {
    const lines: string[] = [];
    const marker = e.active ? paint("accent", "▸ ") : "  ";
    const header = [marker + paint(e.active ? "title" : "strong", e.name)];
    if (e.snapshot?.plan) header.push(paint("muted", e.snapshot.plan));
    if (e.active) header.push(paint("dim", "· active"));
    if (e.showUnavailableMeter && meterUnavailable(e.snapshot?.windows ?? [], e.stale, now)) {
      blocks.push(`${header.join(" ")}\n${paint("muted", "    N/A")}`);
      continue;
    }
    if (e.stale) header.push(paint("warning", "· stale"));
    lines.push(header.join(" "));
    if (e.snapshot) {
      const width = Math.max(...e.snapshot.windows.map((w) => w.label.length), 1);
      for (const w of e.snapshot.windows) {
        const pct = effectivePct(w, now);
        const reset = w.resetsAt && w.resetsAt > now
          ? paint("dim", `resets in ${formatDuration(w.resetsAt.getTime() - now.getTime())} · ${formatAbsolute(w.resetsAt)}`)
          : "";
        const row = [
          paint("muted", w.label.padEnd(width)),
          bar(pct, REPORT_BAR_CELLS, paint),
          paint(levelFor(pct), formatMeter(w, pct).padStart(4)),
          reset,
        ];
        lines.push(`    ${row.join("  ")}`.trimEnd());
      }
      const ageMs = now.getTime() - e.snapshot.fetchedAt.getTime();
      const src = e.snapshot.source ? ` via ${e.snapshot.source}` : "";
      lines.push(paint("dim", `    updated ${ageMs < 60_000 ? "just now" : `${formatDuration(ageMs)} ago`}${src}`));
    }
    if (e.note) lines.push(`    ${paint(e.snapshot ? "warning" : "dim", e.note)}`);
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

export interface LimitAlert {
  /** Stable per window and reset period, so each crossing warns once. */
  key: string;
  message: string;
  level: "warning" | "critical";
}

/**
 * Footer windows at or above the critical threshold that have not been
 * announced yet in their current reset period. Pure: the caller keeps `seen`.
 */
export function limitAlerts(name: string, snap: PlanSnapshot, seen: ReadonlySet<string>, now: Date = new Date()): LimitAlert[] {
  const alerts: LimitAlert[] = [];
  for (const w of snap.windows) {
    if (w.detail) continue;
    const pct = effectivePct(w, now);
    if (pct < CRITICAL_PCT) continue;
    // One alert at 90% and one more at 100%, per window and reset period.
    const stage = pct >= 100 ? "full" : "high";
    const key = `${name}:${w.label}:${w.resetsAt?.getTime() ?? "none"}:${stage}`;
    if (seen.has(key)) continue;
    const reset = w.resetsAt && w.resetsAt > now ? ` · resets in ${formatDuration(w.resetsAt.getTime() - now.getTime())}` : "";
    const used = pct >= 100 ? "limit reached" : `${fmtPct(pct)} used`;
    alerts.push({ key, level: stage === "full" ? "critical" : "warning", message: `${name} ${w.label}: ${used}${reset}` });
  }
  return alerts;
}
