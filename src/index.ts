// pi glue. The only file that touches pi APIs; src/core and src/adapters stay pi-free.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, readStoredCredential, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { loadAdapters } from "./adapters/index.ts";
import { isIdle, SnapshotCache } from "./core/cache.ts";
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
const COPILOT_PROVIDER = "github-copilot";
/** Sorts after STATUS_KEY, so today's usage sits right of the plan limits in the footer. */
const USAGE_STATUS_KEY = "plan-usage";
const USAGE_ENTRY = "plan-usage-report";
/** Footer re-render (countdowns) and TTL-gated refresh of the active provider. */
const TICK_MS = 60_000;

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

export default async function planLimits(pi: ExtensionAPI) {
  const all = await loadAdapters();
  const cache = new SnapshotCache();
  const alerted = new Set<string>();
  let copilotState: { fingerprint?: string; cache: SnapshotCache; alerted: Set<string> } | undefined;
  let enabled: PlanLimitsAdapter[] = [];
  let ctxRef: ExtensionContext | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const env: AdapterEnv = {
    async getPiApiKey(provider) {
      return ctxRef?.modelRegistry.getApiKeyForProvider(provider);
    },
  };

  function readCopilotLogin() {
    const credential = readStoredCredential(COPILOT_PROVIDER);
    if (credential?.type !== "oauth" || typeof credential.refresh !== "string") return;
    const { enterpriseUrl, refresh: token } = credential;
    if (enterpriseUrl !== undefined && typeof enterpriseUrl !== "string") return;
    return { token, enterpriseUrl };
  }

  function servicesFor(adapter: PlanLimitsAdapter) {
    if (!adapter.piProviders.includes(COPILOT_PROVIDER)) return { env, cache, alerted };
    const login = readCopilotLogin();
    const fingerprint = login && createHash("sha256").update(JSON.stringify(login)).digest("hex");
    // Bind requests and their cache to the same login. An in-flight request
    // must not populate the new account's cache after the login changes.
    if (!copilotState || copilotState.fingerprint !== fingerprint) {
      copilotState = { fingerprint, cache: new SnapshotCache(), alerted: new Set<string>() };
    }
    return { env: { ...env, getPiCopilotOAuth: async () => login }, cache: copilotState.cache, alerted: copilotState.alerted };
  }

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
    const paint = paintWith(ctx.ui.theme);
    const adapter = activeAdapter(ctx);
    const state = adapter ? servicesFor(adapter).cache.get(adapter.id) : undefined;
    const limits = adapter && state
      ? formatStatus(state.snapshot, { stale: state.stale, showUnavailableMeter: adapter.showUnavailableMeter, paint, name: adapter.displayName })
      : "";
    ctx.ui.setStatus(STATUS_KEY, limits || undefined);
    const today = formatTodayStatus(todayTotals(usage.records()), paint);
    ctx.ui.setStatus(USAGE_STATUS_KEY, today ? (limits ? `${paint("dim", "│")} ${today}` : today) : undefined);
  }

  function rescanUsage(ctx: ExtensionContext) {
    void usage.scan().then(() => render(ctx), () => {});
  }

  /** Last time the user did something; background polls slow down when idle. */
  let lastActivity = Date.now();
  const touch = () => {
    lastActivity = Date.now();
  };

  async function refreshActive(ctx: ExtensionContext, opts: { idle?: boolean } = {}) {
    const adapter = activeAdapter(ctx);
    if (!adapter) return render(ctx);
    const services = servicesFor(adapter);
    await services.cache.refresh(adapter, services.env, { idle: opts.idle });
    render(ctx);
    try {
      alert(ctx, adapter);
    } catch {
      // ctx went stale during the fetch (reload or shutdown).
    }
  }

  /** One notification per window when it reaches 90%, and again if it hits 100%. */
  function alert(ctx: ExtensionContext, adapter: PlanLimitsAdapter) {
    if (!ctx.hasUI) return;
    const { cache, alerted } = servicesFor(adapter);
    const { snapshot: snap, stale } = cache.get(adapter.id);
    if (!snap || (adapter.showUnavailableMeter && stale)) return;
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
    servicesFor(adapter).cache.put(adapter.id, snap);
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
    render(ctx);
    void refreshActive(ctx);
    rescanUsage(ctx);
    if (ticker) clearInterval(ticker);
    ticker = setInterval(() => {
      if (!ctxRef) return;
      render(ctxRef);
      void refreshActive(ctxRef, { idle: isIdle(lastActivity) });
      // Picks up other pi windows and rolls the footer over at midnight.
      rescanUsage(ctxRef);
    }, TICK_MS);
    ticker.unref?.();
  });

  pi.on("input", async () => {
    touch();
  });

  pi.on("agent_start", async () => {
    touch();
  });

  pi.on("model_select", async (_event, ctx) => {
    ctxRef = ctx;
    touch();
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
    touch();
    void refreshActive(ctx);
  });

  pi.on("session_shutdown", async () => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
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
    description: "Show plan usage and reset times (`refresh` skips the cache, `all` includes providers you are not logged in to)",
    getArgumentCompletions: (prefix) => {
      const options = ["refresh", "all", "refresh all"].filter((o) => o.startsWith(prefix.trim()));
      return options.length ? options.map((o) => ({ value: o, label: o })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      touch();
      computeEnabled(ctx);
      const { refresh: force, all } = parseReportArgs(args);
      const active = activeAdapter(ctx);
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "plan limits: checking…"));

      const entries: ReportEntry[] = await Promise.all(
        enabled.map(async (adapter): Promise<ReportEntry> => {
          const base = { name: adapter.displayName, active: adapter === active, showUnavailableMeter: adapter.showUnavailableMeter };
          const services = servicesFor(adapter);
          const creds = await adapter.hasCredentials(services.env).catch(() => ({ ok: false as const, reason: "credential check failed" }));
          if (!creds.ok) return { ...base, note: creds.reason, missing: true };
          const result = await services.cache.refresh(adapter, services.env, { force });
          if (services.cache !== servicesFor(adapter).cache) return base;
          const s = services.cache.get(adapter.id);
          let note = s.stale && s.error ? `last refresh failed: ${s.error}` : undefined;
          if (result === "backoff") note = `${note ? `${note}; ` : ""}backing off, will retry later`;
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
