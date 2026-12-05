// pi glue. The only file that touches pi APIs; src/core and src/adapters stay pi-free.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { loadAdapters } from "./adapters/index.ts";
import { SnapshotCache } from "./core/cache.ts";
import { formatReport, formatStatus, type Level, type Paint, type ReportEntry } from "./core/format.ts";
import { adapterForProvider, enabledAdapters } from "./core/registry.ts";
import type { AdapterEnv, PlanLimitsAdapter } from "./core/types.ts";

const STATUS_KEY = "plan-limits";
const REPORT_ENTRY = "plan-limits-report";
/** Footer re-render (countdowns) and TTL-gated refresh of the active provider. */
const TICK_MS = 60_000;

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

  const paintFor = (ctx: ExtensionContext): Paint => {
    const theme = ctx.ui.theme;
    const color: Record<Level, Parameters<typeof theme.fg>[0] | undefined> = {
      ok: undefined,
      warning: "warning",
      critical: "error",
      dim: "dim",
    };
    return (level, text) => {
      const c = color[level];
      return c ? theme.fg(c, text) : text;
    };
  };

  function render(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const adapter = activeAdapter(ctx);
    const state = adapter ? cache.get(adapter.id) : undefined;
    if (!adapter || !state?.snapshot) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const text = formatStatus(state.snapshot, { stale: state.stale, paint: paintFor(ctx) });
    ctx.ui.setStatus(STATUS_KEY, text || undefined);
  }

  async function refreshActive(ctx: ExtensionContext, force = false) {
    const adapter = activeAdapter(ctx);
    if (!adapter) return render(ctx);
    await cache.refresh(adapter, env, { force });
    render(ctx);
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
      void refreshActive(ctxRef);
    }, TICK_MS);
    ticker.unref?.();
  });

  pi.on("model_select", async (_event, ctx) => {
    ctxRef = ctx;
    render(ctx);
    void refreshActive(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    if (ingestMessage(event.message)) render(ctx);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    ctxRef = ctx;
    void refreshActive(ctx);
  });

  pi.on("session_shutdown", async () => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
    ctxRef = undefined;
  });

  pi.registerEntryRenderer(REPORT_ENTRY, (entry, _opts, theme) => {
    const data = (entry as { data?: { text?: string } }).data;
    const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(`${theme.bold("Plan limits")}\n${data?.text ?? ""}`, 0, 0));
    return box;
  });

  pi.registerCommand("plan-limits", {
    description: "Show plan usage and reset times for every provider (`refresh` skips the cache)",
    getArgumentCompletions: (prefix) => ("refresh".startsWith(prefix) ? [{ value: "refresh", label: "refresh" }] : null),
    handler: async (args, ctx) => {
      ctxRef = ctx;
      computeEnabled(ctx);
      const force = args.trim() === "refresh";
      const active = activeAdapter(ctx);
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "plan limits: checking…"));

      const entries: ReportEntry[] = await Promise.all(
        enabled.map(async (adapter): Promise<ReportEntry> => {
          const base = { name: adapter.displayName, active: adapter === active };
          const creds = await adapter.hasCredentials(env).catch(() => ({ ok: false as const, reason: "credential check failed" }));
          if (!creds.ok) return { ...base, note: creds.reason };
          const result = await cache.refresh(adapter, env, { force });
          const s = cache.get(adapter.id);
          let note = s.stale && s.error ? `last refresh failed: ${s.error}` : undefined;
          if (result === "backoff") note = `${note ? `${note}; ` : ""}backing off, will retry later`;
          return { ...base, snapshot: s.snapshot, stale: s.stale, note };
        }),
      );
      render(ctx);

      const text = entries.length ? formatReport(entries) : "No supported providers are configured in pi.";
      if (ctx.mode === "tui") pi.appendEntry(REPORT_ENTRY, { text });
      else if (ctx.hasUI) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
}
