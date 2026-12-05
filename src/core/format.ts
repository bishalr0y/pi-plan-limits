import type { PlanSnapshot, PlanWindow } from "./types.ts";

export type Level = "ok" | "warning" | "critical" | "dim";
/** Colouring hook so core stays free of pi's theme. */
export type Paint = (level: Level, text: string) => string;
const plain: Paint = (_l, t) => t;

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

/**
 * A window whose reset time has passed no longer shows its old percentage:
 * the provider has reset it to 0 since the snapshot was taken.
 */
export function effectivePct(w: PlanWindow, now: Date): number {
  return w.resetsAt && w.resetsAt.getTime() <= now.getTime() ? 0 : w.usedPct;
}

function windowShort(w: PlanWindow, now: Date, paint: Paint): string {
  const pct = effectivePct(w, now);
  const reset = w.resetsAt && w.resetsAt > now ? ` ${paint("dim", `↻${formatResetShort(w.resetsAt, now)}`)}` : "";
  return `${w.label} ${paint(levelFor(pct), fmtPct(pct))}${reset}`;
}

export interface StatusOptions {
  stale?: boolean;
  now?: Date;
  paint?: Paint;
}

/** Footer text: `5h 34% ↻2h10m · 7d 61% ↻Sat`. */
export function formatStatus(snap: PlanSnapshot, opts: StatusOptions = {}): string {
  const now = opts.now ?? new Date();
  const paint = opts.paint ?? plain;
  const parts = snap.windows.filter((w) => !w.detail).map((w) => windowShort(w, now, paint));
  if (parts.length === 0) return "";
  const text = parts.join(paint("dim", " · "));
  return opts.stale ? `${text} ${paint("dim", "(stale)")}` : text;
}

export interface ReportEntry {
  name: string;
  snapshot?: PlanSnapshot;
  stale?: boolean;
  /** Last error, or the reason credentials are missing. */
  note?: string;
  active?: boolean;
}

/** Multi-line report for /plan-limits. */
export function formatReport(entries: ReportEntry[], now: Date = new Date()): string {
  const lines: string[] = [];
  for (const e of entries) {
    const header = [e.active ? `▸ ${e.name}` : `  ${e.name}`];
    if (e.snapshot?.plan) header.push(`(${e.snapshot.plan})`);
    if (e.stale) header.push("[stale]");
    lines.push(header.join(" "));
    if (e.snapshot) {
      const width = Math.max(...e.snapshot.windows.map((w) => w.label.length), 1);
      for (const w of e.snapshot.windows) {
        const pct = fmtPct(effectivePct(w, now)).padStart(4);
        const reset = w.resetsAt
          ? `resets ${formatAbsolute(w.resetsAt)} (in ${formatDuration(w.resetsAt.getTime() - now.getTime())})`
          : "";
        lines.push(`    ${w.label.padEnd(width)}  ${pct}  ${reset}`.trimEnd());
      }
      const ageMs = now.getTime() - e.snapshot.fetchedAt.getTime();
      const src = e.snapshot.source ? ` via ${e.snapshot.source}` : "";
      lines.push(`    updated ${ageMs < 60_000 ? "just now" : `${formatDuration(ageMs)} ago`}${src}`);
    }
    if (e.note) lines.push(`    ${e.note}`);
  }
  return lines.join("\n");
}
