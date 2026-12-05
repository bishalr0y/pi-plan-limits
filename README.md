# pi-plan-limits

A [pi](https://pi.dev) extension that shows how much of each AI subscription plan you have used and when each limit resets.

```
Claude 5h ━━─── 34% ↻2h10m · 7d ━━━── 61% ↻Sat
```

![/plan-limits report and footer in pi](https://raw.githubusercontent.com/bishalr0y/pi-plan-limits/main/assets/screenshot.png)

- **Footer** shows the active provider and follows `/model` switches. Percentages are green, turning yellow at 70% and red at 90%. Colours follow your pi theme.
- **Warnings**: a one-time notice when a window reaches 90%, and another if it reaches 100%, with the time until it resets.
- **`/plan-limits`** lists every provider you are logged in to, with plan name, all windows and absolute reset times. `/plan-limits refresh` skips the cache; `/plan-limits all` also lists providers you are not logged in to, with the reason.

It asks each provider's own usage endpoint, so the numbers are account-wide. Usage from the vendor's app, CLI or another machine counts too.

## Install

```bash
pi install npm:pi-plan-limits
# or
pi install git:github.com/bishalr0y/pi-plan-limits@v0.1.2
```

## Providers

| Adapter | pi providers | Windows | Credentials (read-only, in order) |
|---|---|---|---|
| Claude | `pi-claude-cli`, `anthropic`, `claude-code` | 5h, 7d, per-model weekly | `pi-claude-cli` message diagnostics (no request); Claude Code login (macOS Keychain, `~/.claude/.credentials.json`); pi `anthropic` OAuth |
| Codex | `openai-codex` | 5h, weekly | pi `openai-codex` login (`/login`) |
| Cursor | `cursor` (from [pi-cursor-sdk](https://www.npmjs.com/package/pi-cursor-sdk)) | included usage per period (weekly/monthly) | `CURSOR_API_KEY`; cursor-agent login; Cursor app; pi `cursor` key |

An adapter turns on only when pi has one of its providers registered. A provider without credentials is hidden from the footer and shown with the reason in `/plan-limits`.

All three usage endpoints are undocumented and may change. Parsers are tolerant, and a failed fetch keeps the last good numbers marked `(stale)`.

## Safety

- **Credentials are only read.** Claude Code's OAuth token is never refreshed: refreshing rotates the refresh token and logs the `claude` CLI out. When it has expired, the footer goes stale until the CLI renews it.
- Each credential is sent only to its own provider's usage endpoint. Tokens are never logged, stored or put in error messages. Cursor access tokens minted from an API key are cached in memory only.
- Requests: at most one per provider every 5 minutes while you work, every 20 minutes after 10 idle minutes. After errors it backs off (2 min, doubling, up to 1 h). After HTTP 429 it backs off for at least 10 min or `Retry-After`. With `pi-claude-cli`, Claude numbers come free with each response.

## Adding a provider

Add one file to `src/adapters/` that exports a `PlanLimitsAdapter` (see `src/core/types.ts`). It is discovered automatically. `src/core` and `src/adapters` do not import pi, so the fetch layer can be reused outside pi.

```ts
export const myAdapter: PlanLimitsAdapter = {
  id: "my",
  displayName: "My Provider",
  piProviders: ["my-provider"],
  async hasCredentials(env) { /* { ok: true, source } | { ok: false, reason } */ },
  async fetch(signal, env) { /* PlanSnapshot */ },
  fromAssistantMessage(message) { /* optional: free data from responses */ },
};
```

## Development

```bash
npm install
npm run check                                    # typecheck + tests (node --test, no deps)
pi -e . -p "/plan-limits"                        # one-off run without installing
pi install /path/to/pi-plan-limits               # local dev install, then /reload after edits
```

Parser tests run against recorded responses in `test/fixtures/` with tokens removed. The Codex fixture is synthetic, based on CodexBar's decoder, until a real response is recorded.

## Releasing

1. Bump `version` in `package.json` and add a `## [x.y.z]` entry to `CHANGELOG.md`.
2. Commit, then tag and push: `git tag -a vX.Y.Z -m vX.Y.Z && git push origin main vX.Y.Z`.
3. The `Publish` workflow checks that the tag matches `package.json`, runs the tests and publishes to npm with trusted publishing. Approve the release on npmjs.com if staged publishing is on.
