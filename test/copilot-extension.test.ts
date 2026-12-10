import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import planLimits from "../src/index.ts";
import { formatReport, type ReportEntry } from "../src/core/format.ts";

test("changing or removing the Copilot login doesn't reuse another account's meter", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-copilot-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const login = (token?: string) => writeFileSync(join(dir, "auth.json"), JSON.stringify(token ? {
    "github-copilot": { type: "oauth", refresh: token, access: "inference-token", expires: 0 },
  } : {}));
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    assert.ok(auth === "Bearer gho_account1" || auth === "Bearer gho_account2");
    const used = auth === "Bearer gho_account1" ? 200 : 400;
    return Response.json({
      token_based_billing: true,
      quota_snapshots: { premium_interactions: { credits_used: used, entitlement: 1000 } },
    });
  });

  type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
  const commands = new Map<string, Command>();
  const statuses = new Map<string, string | undefined>();
  const entries: ReportEntry[][] = [];
  await planLimits({
    on: () => {},
    registerEntryRenderer: () => {},
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    appendEntry: (_name: string, data: { entries: ReportEntry[] }) => entries.push(data.entries),
  } as unknown as ExtensionAPI);
  const ctx = {
    hasUI: true,
    mode: "tui",
    model: { provider: "github-copilot" },
    modelRegistry: { getRegisteredProviderIds: () => ["github-copilot"], getAll: () => [] },
    ui: { theme: { bold: (text: string) => text, fg: (_tone: string, text: string) => text }, setStatus: statuses.set.bind(statuses) },
  } as unknown as ExtensionCommandContext;
  const run = (args = "") => commands.get("plan-limits")!.handler(args, ctx);

  login("gho_account1");
  await run();
  assert.match(statuses.get("plan-limits") ?? "", /200 \/ 1,000 AI credits used/);

  login("gho_account2");
  await run();
  assert.match(statuses.get("plan-limits") ?? "", /400 \/ 1,000 AI credits used/);
  assert.match(formatReport(entries.at(-1)!), /400 \/ 1,000 AI credits used/);

  login();
  await run("refresh");
  assert.equal(statuses.get("plan-limits"), "GitHub Copilot N/A");
  assert.match(formatReport(entries.at(-1)!), /N\/A/);
  assert.equal(fetch.mock.callCount(), 2);
});
