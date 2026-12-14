// User settings shared by every pi window: a small JSON file next to the
// shared cache. Pi-free; any file error falls back to the defaults.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * How the always-on footer is coloured. The /plan-limits and /usage reports
 * keep their colours: you open those to look at them.
 * - `color`: theme colours, bold percentages (default).
 * - `subtle`: all dim, until a limit reaches the warning threshold.
 * - `plain`: no colour, no bold.
 */
export type FooterStyle = "color" | "subtle" | "plain";
export const FOOTER_STYLES: readonly FooterStyle[] = ["color", "subtle", "plain"];

export interface Settings {
  footerStyle: FooterStyle;
  /** Mini usage bars before each footer percentage. */
  footerBars: boolean;
}

export const DEFAULT_SETTINGS: Settings = { footerStyle: "color", footerBars: true };
export const SETTINGS_FILE = "settings.json";

const isStyle = (v: unknown): v is FooterStyle => typeof v === "string" && (FOOTER_STYLES as readonly string[]).includes(v);

/** "on"/"off", "true"/"false", "1"/"0", "yes"/"no"; undefined for anything else. */
export function parseOnOff(v: string | undefined): boolean | undefined {
  const s = v?.trim().toLowerCase();
  if (s === undefined || s === "") return undefined;
  if (["on", "true", "1", "yes", "show"].includes(s)) return true;
  if (["off", "false", "0", "no", "hide"].includes(s)) return false;
  return undefined;
}

/** File values over defaults, then PI_PLAN_LIMITS_STYLE / PI_PLAN_LIMITS_BARS over the file. */
export function resolveSettings(file: unknown, env: Record<string, string | undefined> = process.env): Settings {
  const f = typeof file === "object" && file !== null ? (file as Record<string, unknown>) : {};
  const style = env.PI_PLAN_LIMITS_STYLE?.trim().toLowerCase();
  return {
    footerStyle: isStyle(style) ? style : isStyle(f.footerStyle) ? f.footerStyle : DEFAULT_SETTINGS.footerStyle,
    footerBars: parseOnOff(env.PI_PLAN_LIMITS_BARS) ?? (typeof f.footerBars === "boolean" ? f.footerBars : DEFAULT_SETTINGS.footerBars),
  };
}

/** Reads `<dir>/settings.json`, re-reading only when the file changes, so every window picks up `/plan-limits style`. */
export class SettingsFile {
  private readonly path: string;
  private cached: { mtimeMs: number; raw: unknown } | undefined;

  constructor(dir: string) {
    this.path = join(dir, SETTINGS_FILE);
  }

  private raw(): unknown {
    try {
      const { mtimeMs } = statSync(this.path);
      if (this.cached?.mtimeMs !== mtimeMs) this.cached = { mtimeMs, raw: JSON.parse(readFileSync(this.path, "utf8")) };
      return this.cached.raw;
    } catch {
      this.cached = undefined;
      return undefined;
    }
  }

  get(env: Record<string, string | undefined> = process.env): Settings {
    return resolveSettings(this.raw(), env);
  }

  /** Persist a change; returns false if the file can't be written. */
  set(patch: Partial<Settings>): boolean {
    const current = this.raw();
    const base = typeof current === "object" && current !== null ? current : {};
    try {
      mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ ...base, ...patch }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.path);
      this.cached = undefined;
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * What a footer style does with a tone: keep its colour, show it dim, or
 * leave the text unstyled. Bold is dropped in every style but `color`.
 */
export function footerTone(style: FooterStyle, tone: string): "keep" | "dim" | "none" {
  if (style === "color") return "keep";
  if (style === "plain") return "none";
  // subtle: only a limit near or at its end gets colour.
  return tone === "warning" || tone === "critical" ? "keep" : "dim";
}

export type SettingsCommand =
  | { kind: "style"; style?: FooterStyle; invalid?: string }
  | { kind: "bars"; bars?: boolean; invalid?: string };

/** `/plan-limits style [color|subtle|plain]` or `/plan-limits bars [on|off]`; undefined for report arguments. */
export function parseSettingsCommand(args: string): SettingsCommand | undefined {
  const [word, value] = args.trim().toLowerCase().split(/\s+/);
  if (word === "style") {
    if (!value) return { kind: "style" };
    return isStyle(value) ? { kind: "style", style: value } : { kind: "style", invalid: value };
  }
  if (word === "bars") {
    if (!value) return { kind: "bars" };
    const bars = parseOnOff(value);
    return bars === undefined ? { kind: "bars", invalid: value } : { kind: "bars", bars };
  }
  return undefined;
}
