import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, footerTone, parseOnOff, parseSettingsCommand, resolveSettings, SettingsFile } from "../src/core/settings.ts";
import { FileStore, sharedKey } from "../src/core/shared.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pl-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("settings: defaults, file values, env overrides, junk ignored", () => {
  assert.deepEqual(resolveSettings(undefined, {}), DEFAULT_SETTINGS);
  assert.deepEqual(resolveSettings({ footerStyle: "subtle", footerBars: false }, {}), { footerStyle: "subtle", footerBars: false });
  assert.deepEqual(resolveSettings({ footerStyle: "neon", footerBars: "nope" }, {}), DEFAULT_SETTINGS);
  assert.deepEqual(
    resolveSettings({ footerStyle: "subtle", footerBars: false }, { PI_PLAN_LIMITS_STYLE: " Plain ", PI_PLAN_LIMITS_BARS: "on" }),
    { footerStyle: "plain", footerBars: true },
  );
  assert.deepEqual(resolveSettings({ footerStyle: "subtle" }, { PI_PLAN_LIMITS_STYLE: "neon", PI_PLAN_LIMITS_BARS: "maybe" }).footerStyle, "subtle");
});

test("settings: on/off words", () => {
  for (const w of ["on", "TRUE", "1", "yes", "show"]) assert.equal(parseOnOff(w), true, w);
  for (const w of ["off", "false", "0", "no", "hide"]) assert.equal(parseOnOff(w), false, w);
  for (const w of [undefined, "", "maybe"]) assert.equal(parseOnOff(w), undefined, String(w));
});

test("settings: file round trip, picked up by another reader, keeps unknown keys", (t) => {
  const dir = tempDir(t);
  const a = new SettingsFile(dir);
  const b = new SettingsFile(dir);
  assert.deepEqual(b.get({}), DEFAULT_SETTINGS);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ someday: 1 }));
  assert.equal(a.set({ footerStyle: "subtle" }), true);
  assert.equal(b.get({}).footerStyle, "subtle");
  assert.equal(a.set({ footerBars: false }), true);
  // Same mtime granularity can hide a quick second write; bump it like a later edit would.
  const later = Date.now() / 1000 + 5;
  utimesSync(join(dir, "settings.json"), later, later);
  assert.deepEqual(b.get({}), { footerStyle: "subtle", footerBars: false });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), { someday: 1, footerStyle: "subtle", footerBars: false });
});

test("settings: corrupt or unwritable file falls back to defaults", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "settings.json"), "{nope");
  assert.deepEqual(new SettingsFile(dir).get({}), DEFAULT_SETTINGS);
  writeFileSync(join(dir, "file"), "x");
  const bad = new SettingsFile(join(dir, "file", "sub"));
  assert.equal(bad.set({ footerStyle: "plain" }), false);
  assert.deepEqual(bad.get({}), DEFAULT_SETTINGS);
});

test("footer tones: color keeps all, subtle colours only warning/critical, plain none", () => {
  for (const tone of ["ok", "warning", "critical", "accent", "muted", "dim", "tokens", "cost"]) {
    assert.equal(footerTone("color", tone), "keep");
    assert.equal(footerTone("plain", tone), "none");
  }
  assert.equal(footerTone("subtle", "warning"), "keep");
  assert.equal(footerTone("subtle", "critical"), "keep");
  for (const tone of ["ok", "accent", "muted", "dim", "tokens", "cost"]) assert.equal(footerTone("subtle", tone), "dim");
});

test("commands: style and bars, with and without values", () => {
  assert.deepEqual(parseSettingsCommand("style subtle"), { kind: "style", style: "subtle" });
  assert.deepEqual(parseSettingsCommand("  STYLE   Plain "), { kind: "style", style: "plain" });
  assert.deepEqual(parseSettingsCommand("style"), { kind: "style" });
  assert.deepEqual(parseSettingsCommand("style neon"), { kind: "style", invalid: "neon" });
  assert.deepEqual(parseSettingsCommand("bars off"), { kind: "bars", bars: false });
  assert.deepEqual(parseSettingsCommand("bars"), { kind: "bars" });
  assert.deepEqual(parseSettingsCommand("bars maybe"), { kind: "bars", invalid: "maybe" });
  for (const a of ["", "refresh", "all", "refresh all"]) assert.equal(parseSettingsCommand(a), undefined, a);
});

test("cache pruning leaves settings.json and other files alone", (t) => {
  const dir = tempDir(t);
  const old = (Date.now() - 30 * 24 * 3_600_000) / 1000;
  const key = sharedKey("fake", "secret");
  for (const f of ["settings.json", "notes.txt", `${key}.json`, `${key}.lock`]) {
    writeFileSync(join(dir, f), "{}");
    utimesSync(join(dir, f), old, old);
  }
  new FileStore(dir).write(sharedKey("other", "secret"), { failures: 0, updatedAt: Date.now() }); // triggers prune
  const left = readdirSync(dir).sort();
  assert.ok(left.includes("settings.json"));
  assert.ok(left.includes("notes.txt"));
  assert.ok(!left.includes(`${key}.json`));
  assert.ok(!left.includes(`${key}.lock`));
});
