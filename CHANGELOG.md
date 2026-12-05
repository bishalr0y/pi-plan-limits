# Changelog

## [0.1.0] - 2026-12-05

### Added

- Footer status for the active provider, e.g. `5h 34% ↻2h10m · 7d 61% ↻Sat`, coloured at 70% and 90%. Updates on session start, on model change, after each agent run, and once a minute for countdowns.
- `/plan-limits [refresh]` lists every configured provider: plan, every window, absolute reset times, and why a provider is unavailable.
- Claude adapter: free usage data from `pi-claude-cli` rate-limit diagnostics, with `api.anthropic.com/api/oauth/usage` as the fallback. Reads Claude Code's token and never refreshes it.
- Codex adapter: `chatgpt.com/backend-api/wham/usage` with pi's `openai-codex` login.
- Cursor adapter: Cursor's dashboard RPC with `CURSOR_API_KEY`, pi's `cursor` key, the cursor-agent login or the Cursor app token.
- Per-provider cache with a 5-minute TTL. On failure it keeps the last good numbers marked stale, and backs off after errors and HTTP 429.
