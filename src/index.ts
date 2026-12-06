// pi glue. The only file that touches pi APIs; src/core and src/adapters stay pi-free.
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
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
  type Paint,
  type ReportEntry,
  type Tone,
} from "./core/format.ts";
import { adapterForProvider, enabledAdapters } from "./core/registry.ts";
import type { AdapterEnv, PlanLimitsAdapter } from "./core/types.ts";

const STATUS_KEY = "plan-limits";
const REPORT_ENTRY = "plan-limits-report";
/** Footer re-render (countdowns) and TTL-gated refresh of the active provider. */
const TICK_MS = 60_000;

/** Map formatter tones to pi theme tokens, so colours follow the user's theme. */
function paintWith(theme: Theme): Paint {
  const fg: Record<Exclude<Tone, "title" | "strong">, Parameters<Theme["fg"]>[0]> = {
    ok: "success",
    warning: "warning",
    critical: "error",
    dim: "dim",
    muted: "muted",
    accent: "accent",
  };
  return (tone, text) => {
    if (tone === "title") return theme.bold(theme.fg("accent", text));
    if (tone === "strong") return theme.bold(theme.fg("text", text));
    const colored = theme.fg(fg[tone], text);
    // Percentages carry the signal: make them bold so they stand out.
    return tone === "ok" || tone === "warning" || tone === "critical" ? theme.bold(colored) : colored;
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
  let enabled: PlanLimitsAdapter[] = [];
  let ctxRef: ExtensionContext | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const env: AdapterEnv = {
    async getPiApiKey(provider) {
      return ctxRef?.modelRegistry.getApiKeyForProvider(provider);
    },
  };

  const activeAdapter = (ctx: ExtensionContext) => adapterForProvider(enabled, ctx.model?.provider);


  function render(ctx: ExtensionContext) {
    try {
      renderUnsafe(ctx);
    } catch {
      // Async refreshes can finish after a reload or shutdown, when pi has made ctx stale.
    }
  }

  function renderUnsafe(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const adapter = activeAdapter(ctx);
    const state = adapter ? cache.get(adapter.id) : undefined;
    if (!adapter || !state?.snapshot) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const text = formatStatus(state.snapshot, {
      stale: state.stale,
      paint: paintWith(ctx.ui.theme),
      name: adapter.displayName,
    });
    ctx.ui.setStatus(STATUS_KEY, text || undefined);
  }

  /** Last time the user did something; background polls slow down when idle. */
  let lastActivity = Date.now();
  const touch = () => {
    lastActivity = Date.now();
  };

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
    if (ticker) clearInterval(ticker);
    ticker = setInterval(() => {
      if (!ctxRef) return;
      render(ctxRef);
      void refreshActive(ctxRef, { idle: isIdle(lastActivity) });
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
    if (ingestMessage(event.message)) render(ctx);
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
          const base = { name: adapter.displayName, active: adapter === active };
          const creds = await adapter.hasCredentials(env).catch(() => ({ ok: false as const, reason: "credential check failed" }));
          if (!creds.ok) return { ...base, note: creds.reason, missing: true };
          const result = await cache.refresh(adapter, env, { force });
          const s = cache.get(adapter.id);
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
