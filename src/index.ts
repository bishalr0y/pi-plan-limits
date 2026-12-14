// pi glue. The only file that touches pi APIs; src/core and src/adapters stay pi-free.
import { homedir } from "node:os";
import { join } from "node:path";
import * as piAgent from "@earendil-works/pi-coding-agent";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { loadAdapters } from "./adapters/index.ts";
import { isIdle, SnapshotCache, type CachePolicy } from "./core/cache.ts";
import { FileStore } from "./core/shared.ts";
import { FOOTER_STYLES, footerTone, parseSettingsCommand, SettingsFile, type FooterStyle } from "./core/settings.ts";
import {
  formatReport,
  formatStatus,
  hiddenHint,
  limitAlerts,
  parseReportArgs,
  visibleEntries,
  type ReportEntry,
  type Tone,
} from "./core/format.ts";
import { adapterForProvider, enabledAdapters } from "./core/registry.ts";
import type { AdapterEnv, PlanLimitsAdapter } from "./core/types.ts";
import { buildReport, parseRange, RANGES, todayTotals, type UsageReport } from "./usage/aggregate.ts";
import { formatTodayStatus, formatUsageReport, type Paint as UsagePaint, type UsageTone } from "./usage/format.ts";
import { recordFromMessage } from "./usage/records.ts";
import { UsageScanner } from "./usage/scanner.ts";

const STATUS_KEY = "plan-limits";
const REPORT_ENTRY = "plan-limits-report";
/** Sorts after STATUS_KEY, so today's usage sits right of the plan limits in the footer. */
const USAGE_STATUS_KEY = "plan-usage";
const USAGE_ENTRY = "plan-usage-report";
/** Footer re-render (countdowns) and TTL-gated refresh of the active provider. */
const TICK_MS = 60_000;
/** No input and no running agent for this long: background polling stops until the next input. */
export const PAUSE_AFTER_MS = 60 * 60_000;
/** First background fetch after start waits up to this long, so windows opened together don't fire at once. */
const START_JITTER_MS = 10_000;

/** Test seams; pi calls the extension with `pi` only. */
export interface PlanLimitsOptions {
  /** Directory for the cache shared between pi processes. Default: `<agent dir>/pi-plan-limits`. */
  cacheDir?: string;
  /** Delay before the first background fetch. Default: random up to 10 s. */
  startDelayMs?: () => number;
  now?: () => number;
  policy?: Partial<CachePolicy>;
}

/** Standard ANSI colours (SGR 31–36, 91–96): the same hues in any terminal theme. */
const ANSI = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, brightBlue: 94, brightMagenta: 95 } as const;
const ansi = (code: number, text: string) => `\x1b[${code}m${text}\x1b[39m`;

/** Fixed colours for usage tones; generic on purpose, not tied to the pi theme. */
const USAGE_COLORS: Record<Exclude<UsageTone, Tone | "heading">, number> = {
  tokens: ANSI.cyan,
  cost: ANSI.green,
  cache: ANSI.blue,
  calls: ANSI.magenta,
  input: ANSI.blue,
  output: ANSI.magenta,
  cacheRead: ANSI.cyan,
  cacheWrite: ANSI.yellow,
  // Heat, cool → hot.
  heat1: ANSI.blue,
  heat2: ANSI.cyan,
  heat3: ANSI.magenta,
  heat4: ANSI.red,
  series0: ANSI.cyan,
  series1: ANSI.magenta,
  series2: ANSI.yellow,
  series3: ANSI.green,
  series4: ANSI.blue,
  series5: ANSI.red,
  series6: ANSI.brightBlue,
  series7: ANSI.brightMagenta,
};

/**
 * Plan-limits tones and greys follow the pi theme; usage tones use the
 * fixed ANSI colours above.
 */
function paintWith(theme: Theme): UsagePaint {
  const fg: Record<Exclude<Tone, "title" | "strong">, Parameters<Theme["fg"]>[0]> = {
    ok: "success",
    warning: "warning",
    critical: "error",
    dim: "dim",
    muted: "muted",
    accent: "accent",
  };
  const bold = new Set<UsageTone>(["ok", "warning", "critical", "tokens", "cost", "cache", "calls"]);
  return (tone, text) => {
    if (tone === "title") return theme.bold(theme.fg("accent", text));
    if (tone === "strong") return theme.bold(theme.fg("text", text));
    if (tone === "heading") return theme.bold(ansi(ANSI.yellow, text));
    const colored = tone in fg ? theme.fg(fg[tone as keyof typeof fg], text) : ansi(USAGE_COLORS[tone as keyof typeof USAGE_COLORS], text);
    // Percentages and headline numbers carry the signal: bold so they stand out.
    return bold.has(tone) ? theme.bold(colored) : colored;
  };
}

/**
 * Footer colours for a style: `color` is paintWith as is; `subtle` shows
 * everything dim except warning/critical levels; `plain` adds no styling.
 * Only `color` uses bold.
 */
function footerPaintWith(theme: Theme, style: FooterStyle): UsagePaint {
  const full = paintWith(theme);
  if (style === "color") return full;
  return (tone, text) => {
    const how = footerTone(style, tone);
    if (how === "none") return text;
    if (how === "dim") return theme.fg("dim", text);
    return theme.fg(tone === "critical" ? "error" : "warning", text);
  };
}

/** Report entries survive a session reload as JSON; revive the dates. */
interface StoredReport {
  entries?: ReportEntry[];
  at?: string;
  /** Providers hidden because they have no login (0.1.2+). */
  hidden?: number;
  /** v0.1.0 entries stored pre-formatted text. */
  text?: string;
}

function reviveEntries(entries: ReportEntry[]): ReportEntry[] {
  return entries.map((e) =>
    e.snapshot
      ? {
          ...e,
          snapshot: {
            ...e.snapshot,
            fetchedAt: new Date(e.snapshot.fetchedAt),
            windows: e.snapshot.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ? new Date(w.resetsAt) : undefined })),
          },
        }
      : e,
  );
}

export default async function planLimits(pi: ExtensionAPI, opts: PlanLimitsOptions = {}) {
  const all = await loadAdapters();
  const now = opts.now ?? Date.now;
  const dataDir = opts.cacheDir ?? join(getAgentDir(), "pi-plan-limits");
  const store = new FileStore(dataDir, now);
  const settings = new SettingsFile(dataDir);
  const cache = new SnapshotCache(opts.policy, now, store);
  const startDelay = opts.startDelayMs ?? (() => Math.random() * START_JITTER_MS);
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let enabled: PlanLimitsAdapter[] = [];
  let ctxRef: ExtensionContext | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const env: AdapterEnv = {
    async getPiApiKey(provider) {
      return ctxRef?.modelRegistry.getApiKeyForProvider(provider);
    },
    async readPiCredential(provider) {
      // Namespace lookup: older pi versions may not export readStoredCredential.
      const read = (piAgent as { readStoredCredential?: (id: string) => unknown }).readStoredCredential;
      const cred = typeof read === "function" ? read(provider) : undefined;
      return cred && typeof cred === "object" ? (cred as Record<string, unknown>) : undefined;
    },
  };

  const activeAdapter = (ctx: ExtensionContext) => adapterForProvider(enabled, ctx.model?.provider);

  const expandHome = (p: string | undefined) => (p?.startsWith("~") ? join(homedir(), p.slice(1)) : p);
  const usage = new UsageScanner(() => [
    expandHome(process.env.PI_CODING_AGENT_SESSION_DIR),
    join(getAgentDir(), "sessions"),
    // Covers a custom `sessionDir` setting or --session-dir.
    ctxRef?.sessionManager.getSessionDir(),
  ].filter((p): p is string => !!p));

  function render(ctx: ExtensionContext) {
    try {
      renderUnsafe(ctx);
    } catch {
      // Async refreshes can finish after a reload or shutdown, when pi has made ctx stale.
    }
  }

  function renderUnsafe(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const { footerStyle, footerBars } = settings.get();
    const paint = footerPaintWith(ctx.ui.theme, footerStyle);
    const adapter = activeAdapter(ctx);
    const state = adapter ? cache.get(adapter.id) : undefined;
    const limits = adapter && state?.snapshot
      ? formatStatus(state.snapshot, { stale: state.stale, paint, name: adapter.displayName, bars: footerBars })
      : "";
    ctx.ui.setStatus(STATUS_KEY, limits || undefined);
    const today = formatTodayStatus(todayTotals(usage.records()), paint);
    ctx.ui.setStatus(USAGE_STATUS_KEY, today ? (limits ? `${paint("dim", "│")} ${today}` : today) : undefined);
  }

  function rescanUsage(ctx: ExtensionContext) {
    void usage.scan().then(() => render(ctx), () => {});
  }

  /** Last time the user did something; background polls slow down when idle. */
  let lastActivity = now();
  let agentRunning = false;
  const touch = () => {
    lastActivity = now();
  };
  /** Nobody has used this window for an hour and no agent runs: no background requests. */
  const paused = () => !agentRunning && now() - lastActivity >= PAUSE_AFTER_MS;

  async function refreshActive(ctx: ExtensionContext, opts: { idle?: boolean } = {}) {
    const adapter = activeAdapter(ctx);
    if (!adapter) return render(ctx);
    await cache.refresh(adapter, env, { idle: opts.idle });
    render(ctx);
    try {
      alert(ctx, adapter);
    } catch {
      // ctx went stale during the fetch (reload or shutdown).
    }
  }

  /** Windows already announced near their limit, per reset period (this pi process). */
  const alerted = new Set<string>();

  /** One notification per window when it reaches 90%, and again if it hits 100%. */
  function alert(ctx: ExtensionContext, adapter: PlanLimitsAdapter) {
    if (!ctx.hasUI) return;
    const snap = cache.get(adapter.id).snapshot;
    if (!snap) return;
    for (const a of limitAlerts(adapter.displayName, snap, alerted)) {
      alerted.add(a.key);
      ctx.ui.notify(a.message, a.level === "critical" ? "error" : "warning");
    }
  }

  /** Free data: assistant messages that carry provider usage (e.g. pi-claude-cli diagnostics). */
  function ingestMessage(message: unknown): boolean {
    if (typeof message !== "object" || message === null) return false;
    const m = message as { role?: string; provider?: string };
    if (m.role !== "assistant") return false;
    const adapter = adapterForProvider(enabled, m.provider);
    const snap = adapter?.fromAssistantMessage?.(message);
    if (!adapter || !snap) return false;
    cache.put(adapter.id, snap);
    // Free numbers: let other pi windows use them instead of asking.
    void cache.share(adapter, env).catch(() => {});
    if (ctxRef) alert(ctxRef, adapter);
    return true;
  }

  function computeEnabled(ctx: ExtensionContext) {
    const registry = ctx.modelRegistry;
    const providers = new Set<string>(registry.getRegisteredProviderIds());
    for (const m of registry.getAll()) providers.add(m.provider);
    enabled = enabledAdapters(all, providers);
  }

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    touch();
    computeEnabled(ctx);
    // Seed from the newest usage-carrying message already in this session.
    const branch = ctx.sessionManager.getBranch();
    const seeded = new Set<string>();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as { type?: string; message?: { provider?: string } };
      if (entry.type !== "message" || !entry.message) continue;
      const id = adapterForProvider(enabled, entry.message.provider)?.id;
      if (!id || seeded.has(id)) continue;
      if (ingestMessage(entry.message)) seeded.add(id);
    }
    // Headless runs (pi --print, RPC) have no footer: no background requests or scans.
    // /plan-limits and /usage still work when run explicitly.
    if (!ctx.hasUI) return;
    render(ctx);
    // Show what other pi windows already know, then fetch after a short random delay.
    const active = activeAdapter(ctx);
    if (active) void cache.load(active, env).then(() => render(ctx), () => {});
    if (startTimer) clearTimeout(startTimer);
    startTimer = setTimeout(() => {
      startTimer = undefined;
      if (ctxRef) void refreshActive(ctxRef);
    }, startDelay());
    startTimer.unref?.();
    rescanUsage(ctx);
    if (ticker) clearInterval(ticker);
    ticker = setInterval(() => {
      if (!ctxRef) return;
      render(ctxRef);
      if (!paused()) void refreshActive(ctxRef, { idle: isIdle(lastActivity, now()) });
      // Picks up other pi windows and rolls the footer over at midnight.
      rescanUsage(ctxRef);
    }, TICK_MS);
    ticker.unref?.();
  });

  pi.on("input", async (_event, ctx) => {
    const wasPaused = paused();
    touch();
    // Back from a long break: one refresh (TTL- and cache-gated) instead of waiting for the ticker.
    if (wasPaused && ctx.hasUI) {
      ctxRef = ctx;
      void refreshActive(ctx);
    }
  });

  pi.on("agent_start", async () => {
    agentRunning = true;
    touch();
  });

  pi.on("model_select", async (_event, ctx) => {
    ctxRef = ctx;
    touch();
    if (!ctx.hasUI) return;
    render(ctx);
    void refreshActive(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    const record = recordFromMessage(event.message, Date.now());
    if (record) usage.addLive(record);
    if (ingestMessage(event.message) || record) render(ctx);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    ctxRef = ctx;
    agentRunning = false;
    touch();
    if (!ctx.hasUI) return;
    void refreshActive(ctx);
  });

  pi.on("session_shutdown", async () => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
    if (startTimer) clearTimeout(startTimer);
    startTimer = undefined;
    ctxRef = undefined;
  });

  pi.registerEntryRenderer(REPORT_ENTRY, (entry, _opts, theme) => {
    const data = (entry as { data?: StoredReport }).data ?? {};
    const hint = hiddenHint(data.hidden ?? 0);
    let body = data.entries
      ? data.entries.length
        ? formatReport(reviveEntries(data.entries), data.at ? new Date(data.at) : new Date(), paintWith(theme))
        : theme.fg("dim", hint ? "No providers logged in." : "No supported providers are configured in pi.")
      : (data.text ?? "");
    if (hint) body += `\n\n${theme.fg("dim", hint)}`;
    const title = `${theme.fg("accent", "◆")} ${theme.bold("Plan limits")}`;
    // No background fill: the report sits on the terminal background like the rest of the transcript.
    const box = new Box(1, 1);
    box.addChild(new Text(`${title}\n\n${body}`, 0, 0));
    return box;
  });

  pi.registerEntryRenderer(USAGE_ENTRY, (entry, _opts, theme) => {
    const report = (entry as { data?: { report?: UsageReport } }).data?.report;
    const title = `${theme.fg("accent", "◆")} ${theme.bold("Usage")}`;
    const body = report ? formatUsageReport(report, paintWith(theme)) : theme.fg("dim", "No report data.");
    const box = new Box(1, 1);
    box.addChild(new Text(`${title}\n\n${body}`, 0, 0));
    return box;
  });

  pi.registerCommand("usage", {
    description: "Tokens and estimated cost from pi sessions: today, 7d (default), 30d or 90d",
    getArgumentCompletions: (prefix) => {
      const options = RANGES.filter((o) => o.startsWith(prefix.trim()));
      return options.length ? options.map((o) => ({ value: o, label: o })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      touch();
      await usage.scan();
      const report = buildReport(usage.records(), parseRange(args));
      render(ctx);
      if (ctx.mode === "tui") pi.appendEntry(USAGE_ENTRY, { report });
      else if (ctx.hasUI) ctx.ui.notify(formatUsageReport(report), "info");
      else console.log(formatUsageReport(report));
    },
  });

  pi.registerCommand("plan-limits", {
    description:
      "Show plan usage and reset times (`refresh` skips the cache, `all` includes providers you are not logged in to; `style color|subtle|plain` and `bars on|off` set the footer look)",
    getArgumentCompletions: (prefix) => {
      const options = ["refresh", "all", "refresh all", ...FOOTER_STYLES.map((s) => `style ${s}`), "bars on", "bars off"].filter((o) =>
        o.startsWith(prefix.trim()),
      );
      return options.length ? options.map((o) => ({ value: o, label: o })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      touch();
      const settingsCmd = parseSettingsCommand(args);
      if (settingsCmd) {
        const say = (text: string, level: "info" | "error" = "info") =>
          ctx.hasUI ? ctx.ui.notify(text, level) : level === "error" ? console.error(text) : console.log(text);
        const envNote = (name: string) => (process.env[name] ? ` (${name} is set and overrides this)` : "");
        if (settingsCmd.invalid !== undefined) {
          const valid = settingsCmd.kind === "style" ? FOOTER_STYLES.join(", ") : "on, off";
          return say(`plan limits: unknown ${settingsCmd.kind} "${settingsCmd.invalid}", use ${valid}`, "error");
        }
        if (settingsCmd.kind === "style" && settingsCmd.style) {
          if (!settings.set({ footerStyle: settingsCmd.style })) return say("plan limits: could not save the setting", "error");
          say(`plan limits: footer style ${settingsCmd.style}${envNote("PI_PLAN_LIMITS_STYLE")}`);
        } else if (settingsCmd.kind === "bars" && settingsCmd.bars !== undefined) {
          if (!settings.set({ footerBars: settingsCmd.bars })) return say("plan limits: could not save the setting", "error");
          say(`plan limits: footer bars ${settingsCmd.bars ? "on" : "off"}${envNote("PI_PLAN_LIMITS_BARS")}`);
        } else {
          const cur = settings.get();
          say(settingsCmd.kind === "style"
            ? `plan limits: footer style ${cur.footerStyle} (${FOOTER_STYLES.join(", ")})`
            : `plan limits: footer bars ${cur.footerBars ? "on" : "off"}`);
        }
        render(ctx);
        return;
      }
      computeEnabled(ctx);
      const { refresh: force, all } = parseReportArgs(args);
      const active = activeAdapter(ctx);
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "plan limits: checking…"));

      const entries: ReportEntry[] = await Promise.all(
        enabled.map(async (adapter): Promise<ReportEntry> => {
          const base = { name: adapter.displayName, active: adapter === active };
          const creds = await adapter.hasCredentials(env).catch(() => ({ ok: false as const, reason: "credential check failed" }));
          if (!creds.ok) return { ...base, note: creds.reason, missing: true };
          const result = await cache.refresh(adapter, env, { force });
          const s = cache.get(adapter.id);
          let note = s.stale && s.error ? `last refresh failed: ${s.error}` : undefined;
          if (result === "backoff") note = `${note ? `${note}; ` : ""}backing off, will retry later`;
          if (result === "busy") note = `${note ? `${note}; ` : ""}another pi window is refreshing; showing the last numbers`;
          return { ...base, snapshot: s.snapshot, stale: s.stale, note };
        }),
      );
      render(ctx);

      const now = new Date();
      const { shown, hidden } = visibleEntries(entries, all);
      const hint = hiddenHint(hidden);
      let text = shown.length
        ? formatReport(shown, now)
        : hint
          ? "No providers logged in."
          : "No supported providers are configured in pi.";
      if (hint) text += `\n\n${hint}`;
      if (ctx.mode === "tui") {
        pi.appendEntry(REPORT_ENTRY, { entries: shown, at: now.toISOString(), hidden } satisfies StoredReport);
      }
      else if (ctx.hasUI) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
}
