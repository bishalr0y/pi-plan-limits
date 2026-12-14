import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import planLimits, { PAUSE_AFTER_MS } from "../src/index.ts";
import { fixture } from "./helpers.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<void>;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };

/**
 * The real extension against a fake pi: only `github-copilot` is registered,
 * logged in through a temp agent dir; every usage request is counted.
 */
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pl-index-"));
  const saved = { agent: process.env.PI_CODING_AGENT_DIR, xdg: process.env.XDG_CONFIG_HOME, token: process.env.COPILOT_GITHUB_TOKEN, sessions: process.env.PI_CODING_AGENT_SESSION_DIR };
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.XDG_CONFIG_HOME = dir;
  process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
  delete process.env.COPILOT_GITHUB_TOKEN;
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", refresh: "ghu_test", access: "tid=x", expires: 0 } }));
  t.after(() => {
    for (const [k, v] of [["PI_CODING_AGENT_DIR", saved.agent], ["XDG_CONFIG_HOME", saved.xdg], ["COPILOT_GITHUB_TOKEN", saved.token], ["PI_CODING_AGENT_SESSION_DIR", saved.sessions]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(fixture("copilot-user-paid.json")));
  // Date and the 60 s ticker move together; setTimeout stays real (start delay 0, lock waits).
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });

  const printed: string[] = [];
  t.mock.method(console, "log", (s: string) => void printed.push(s));

  /** One pi window: an extension instance on the shared cache dir and clock. */
  async function openWindow() {
    const handlers = new Map<string, Handler>();
    const commands = new Map<string, Command>();
    const statuses = new Map<string, string | undefined>();
    await planLimits(
      {
        on: (name: string, h: Handler) => handlers.set(name, h),
        registerCommand: (name: string, c: Command) => commands.set(name, c),
        registerEntryRenderer: () => {},
        appendEntry: () => {},
      } as unknown as ExtensionAPI,
      { cacheDir: join(dir, "cache"), startDelayMs: () => 0, policy: { lockWaitMs: 20 } },
    );
    const emit = async (name: string, c: unknown) => {
      await handlers.get(name)!({}, c);
      await settle();
    };
    return { emit, commands, statuses, ctx: (hasUI: boolean) => ctx(hasUI, statuses) };
  }

  const ctx = (hasUI: boolean, statuses: Map<string, string | undefined>) => ({
    hasUI,
    mode: hasUI ? "tui" : "print",
    model: { provider: "github-copilot" },
    modelRegistry: { getRegisteredProviderIds: () => ["github-copilot"], getAll: () => [], getApiKeyForProvider: async () => undefined },
    sessionManager: { getBranch: () => [], getSessionDir: () => join(dir, "sessions") },
    ui: { theme: { bold: (s: string) => s, fg: (_: string, s: string) => s }, setStatus: (k: string, v?: string) => void statuses.set(k, v), notify: () => {} },
  });
  /** Let pending fetches and file I/O finish. */
  const settle = async () => {
    // Microtasks and file I/O, then one real wait longer than lockWaitMs (20 ms).
    for (let j = 0; j < 20; j++) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 25));
    for (let j = 0; j < 20; j++) await new Promise((r) => setImmediate(r));
  };
  const tick = async (minutes = 1) => {
    for (let i = 0; i < minutes; i++) {
      t.mock.timers.tick(60_000);
      await settle();
    }
  };
  const requests = () => fetch.mock.calls.filter((c) => String(c.arguments[0]).includes("copilot_internal")).length;
  const first = await openWindow();
  return { ...first, openWindow, tick, settle, requests, printed };
}

test("headless (pi --print): no background requests, /plan-limits still works", async (t) => {
  const { ctx, emit, tick, settle, requests, commands, printed } = await setup(t);
  const c = ctx(false);
  await emit("session_start", c);
  await emit("model_select", c);
  await emit("agent_start", c);
  await emit("agent_settled", c);
  await tick(30);
  assert.equal(requests(), 0);

  await commands.get("plan-limits")!.handler("", c);
  await settle();
  assert.equal(requests(), 1);
  assert.match(printed.join("\n"), /credits .*26% {2}2,084 \/ 8,000 credits/);
});

test("interactive: fetch shortly after start, then once per TTL", async (t) => {
  const { ctx, emit, tick, requests, statuses } = await setup(t);
  const c = ctx(true);
  await emit("session_start", c);
  assert.equal(requests(), 1); // after the start delay (0 here)
  assert.match(statuses.get("plan-limits") ?? "", /^Copilot credits .* 26%/);
  // Someone typing every minute: the 5 min TTL applies.
  for (let m = 1; m <= 14; m++) {
    await emit("input", c);
    await tick(1);
  }
  assert.equal(requests(), 3); // minutes 0, 5, 10
});

test("idle an hour: polling pauses; the next input refreshes once", async (t) => {
  const { ctx, emit, tick, requests } = await setup(t);
  const c = ctx(true);
  await emit("session_start", c);
  await tick(1);
  const atStart = requests();
  // Idle: 20 min TTL until the pause at 60 min, then nothing.
  await tick(PAUSE_AFTER_MS / 60_000);
  const beforePause = requests();
  await tick(90);
  assert.equal(requests(), beforePause);
  assert.ok(beforePause - atStart <= 3, `idle hour made ${beforePause - atStart} requests`);

  await emit("input", c);
  assert.equal(requests(), beforePause + 1);
});

test("a running agent keeps polling while nobody types", async (t) => {
  const { ctx, emit, tick, requests } = await setup(t);
  const c = ctx(true);
  await emit("session_start", c);
  await emit("agent_start", c);
  await tick(1);
  const atStart = requests();
  await tick(PAUSE_AFTER_MS / 60_000 + 60);
  assert.ok(requests() > atStart + 3, "agent run should not pause polling");
});

test("five windows share one cache: one request per TTL", async (t) => {
  const { openWindow, tick, requests } = await setup(t);
  const windows = [await openWindow(), await openWindow(), await openWindow(), await openWindow(), await openWindow()];
  for (const w of windows) await w.emit("session_start", w.ctx(true));
  for (let m = 0; m < 15; m++) {
    for (const w of windows) await w.emit("input", w.ctx(true));
    await tick(1);
  }
  assert.equal(requests(), 4); // five windows, 15 minutes: minutes 0, 5, 10, 15 (not 20)
});

test("footer style: color, subtle (colour only near a limit), plain; bars off; reports unchanged", async (t) => {
  const { emit, ctx, commands, statuses, settle } = await setup(t);
  // A theme that shows what was painted: <tone>text</tone>, **bold**.
  const marked = { ...ctx(true), ui: { ...ctx(true).ui, theme: { bold: (s: string) => `**${s}**`, fg: (tone: string, s: string) => `<${tone}>${s}</${tone}>` } } };
  const run = async (args: string) => {
    await commands.get("plan-limits")!.handler(args, marked);
    await settle();
  };
  await emit("session_start", marked);
  const footer = () => statuses.get("plan-limits") ?? "";

  // color (default): accent name, bold success percentage, coloured bar.
  assert.match(footer(), /<accent>Copilot<\/accent>/);
  assert.match(footer(), /\*\*<success>26%<\/success>\*\*/);

  await run("style subtle");
  assert.doesNotMatch(footer(), /\*\*|<accent>|<success>/);
  assert.match(footer(), /<dim>Copilot<\/dim>.*<dim>26%<\/dim>/);

  await run("style plain");
  assert.doesNotMatch(footer(), /<|\*\*/);
  assert.match(footer(), /^Copilot credits ━──── 26% ↻(Jan 1|Dec 31)$/);

  await run("bars off");
  assert.match(footer(), /^Copilot credits 26% ↻(Jan 1|Dec 31)$/);

  // /plan-limits report keeps full colour whatever the footer style.
  const notes: string[] = [];
  const reportCtx = { ...marked, mode: "rpc", ui: { ...marked.ui, notify: (s: string) => void notes.push(s) } };
  await commands.get("plan-limits")!.handler("", reportCtx);
  assert.match(notes.join("\n"), /2,084 \/ 8,000 credits/);
});

test("footer style subtle: a limit at 90%+ still turns red", async (t) => {
  const { emit, ctx, commands, statuses, settle } = await setup(t);
  const body = structuredClone(fixture("copilot-user-paid.json")) as { quota_snapshots: { premium_interactions: { credits_used: number } } };
  body.quota_snapshots.premium_interactions.credits_used = 7600; // 95%
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const marked = { ...ctx(true), ui: { ...ctx(true).ui, theme: { bold: (s: string) => `**${s}**`, fg: (tone: string, s: string) => `<${tone}>${s}</${tone}>` } } };
  await commands.get("plan-limits")!.handler("style subtle", marked);
  await emit("session_start", marked);
  await settle();
  assert.match(statuses.get("plan-limits") ?? "", /<error>95%<\/error>/);
  assert.doesNotMatch(statuses.get("plan-limits") ?? "", /\*\*/);
});

test("footer style: unknown values are rejected, nothing saved", async (t) => {
  const { ctx, commands } = await setup(t);
  const errors: string[] = [];
  const c = { ...ctx(true), ui: { ...ctx(true).ui, notify: (s: string, level: string) => void (level === "error" && errors.push(s)) } };
  await commands.get("plan-limits")!.handler("style neon", c);
  await commands.get("plan-limits")!.handler("bars maybe", c);
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /unknown style "neon", use color, subtle, plain/);
});
