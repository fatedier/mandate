---
name: mandate-settings
description: How to read, explain, and change Mandate's own settings with the settings tool. Load before unfamiliar or multi-field settings edits, provider setup, or explaining what a setting does.
scope: [personal]
---

# Mandate Settings

Use `settings` for Mandate config, providers, routes, pinned composer models, external MCP servers, and quotas. Never hand-edit `config.json` or call local settings HTTP endpoints via `bash` when `settings` covers it.

For exact field names, enums, inheritance, and patch shapes across all 12 sections, read `sections.md` (`skill({ action: "read", name: "mandate-settings", path: "sections.md" })`).

## Standard workflow

1. **Read first**: Call `settings` (`action: "get"`, optional `section`) to inspect current provider IDs (`prv_…`), routes, and values before editing.
2. **Verify providers/models**: Use `probe_models` (unsaved config), `list_models` (`refresh: true` for live), or `check_provider`. Copy live catalog capabilities (`input`, `supportsReasoning`, `protocol`, `kind`); for unlisted chat models, omit `input` so Mandate keeps default `["text", "image"]`.
3. **Never handle plaintext secrets**: Never ask users to paste keys/tokens/credentialed proxy URLs in chat. Check `secrets` (`list`), request missing ones via `secrets` (`ask`), and pass only secret names via `apiKeySecret`, `proxySecret`, or `secretRefs`.
4. **Minimal change**: Use `create_provider`/`update_provider`/`delete_provider` for providers, `create_mcp`/`update_mcp`/`delete_mcp`/`check_mcp` for external MCP servers, `set_pinned_models` for composer pins, and `update` for other sections.
5. **Report clearly**: Summarize `before -> after` and note `restartRequired: true` when set (only `server.host`/`server.port` need a restart; everything else hot-reloads).

## Actions

- **`get`**: Read redacted settings (`section`: `all` default, `server`, `models`, `agent`, `memory`, `voice`, `webSearch`, `notifications`, `retention`, `schedules`, `skills`, `pinnedModels`, `mcp`). Secrets are never returned (`*Configured`/`[REDACTED]`).
- **`update`**: Partial `patch` for any section except `models.providers`. Optional `secretRefs: [{ path, secretName }]` injects secrets server-side.
- **`create_provider`**: Create `provider: { name, type, ... }`; returns immutable `providerId` (`prv_…`). Auto-populates `models.default.model` if unset.
- **`update_provider`**: Merge into existing provider (`providerId` = `prv_…` or unique case-insensitive name). Omitting `proxy`/`models` preserves saved values. Prefer `upsertModels` (merges by `id`) and `removeModels` (ID list) over replacing `models`. `{ name }` alone uses a fast rename path keeping ACP sessions, cache seals, and pauses intact.
- **`delete_provider`**: Permanently delete `providerId` (refused with `references` if still used by any route, fallback, memory embedding, or web search). Requires `confirmedByUser: true`.
- **`list_models`**: Configured/live models for `providerId` (`refresh: true` queries live).
- **`probe_models`**: Probe candidate `provider` settings. Pass `providerId` when tweaking an existing provider to reuse saved credentials (changing `baseURL` or `proxy` requires fresh `apiKeySecret`).
- **`check_provider`**: Live connectivity/auth check on `providerId`.
- **`create_mcp` / `update_mcp` / `delete_mcp` / `check_mcp`**: Manage external MCP servers (`mcpId` = `mcp_…` or unique name). Use `{{secret:name}}` (or `Bearer {{secret:name}}`) in sensitive `headers`/`env` and `{{secret:name}}` in OAuth `auth.clientSecret`, or omit secrets/OAuth login so the user finishes them in Settings → MCP. `delete_mcp` requires `confirmedByUser: true`.
- **`set_pinned_models`**: Pass either `modelRef` + `pin` (single toggle) or `pinned: ["prv_…/model", ...]` (replace list), never both.
- **`quotas`**: Live remaining quotas for ACP subscriptions (`agy`, `grok`, Codex `openai`), signed-in `cindy`, and `opencode-go` (optional `providerId`, `refresh: true`).

## Secrets and safety guardrails

- **Provider credentials**: Pass `apiKeySecret` or `proxySecret` inside `provider`. Pass `clearApiKey: true` (never with `apiKeySecret`) to remove a key. Non-credentialed `proxy` (`""`, `"direct"`, or `http(s)/socks5(h)://host:port` without userinfo) may be passed directly.
- **`secretRefs` allowlist (`update`)**:
  - `voice.apiKey`, `voice.profiles.<openai|qwen>.apiKey`
  - `voice.proxy`, `voice.profiles.<openai|qwen>.proxy` (`"direct"` or valid `http(s)`/`socks5(h)` URL)
  - `webSearch.kinds.<kindId>.<secretField>` (e.g., `tavily.apiKey`, `exa.apiKey`)
  - `notifications.upsert.<index>.values.<secretKey>` (parent `upsert` entry must exist in `patch`)
- **Self-change protection**: Refuses edits that would clear `agent.personalModel`, route personal onto an unrunnable model, or break the provider serving personal or the invoking thread's active override/fallback. Switch active routes first.
- **High-risk confirmation (`confirmedByUser: true`)**: Required for (1) `delete_provider` / `delete_mcp`, (2) changing `server.host`/`server.port`, (3) disabling `agent.toolReviewEnabled` (directly, via `null`, or by removing the last Judgement LLM in `update`/`update_provider`) or editing `agent.toolReviewRules`. If `{ needsConfirmation: true, reasons }` is returned, ask via `questions` (`ask`) first.
- **Settings UI only**: OAuth 2.1 browser sign-ins for MCP servers, interactive sign-ins (`codex` OAuth, `cindy` login), and SQLite `VACUUM` stay in the Settings UI.

## Sections at a glance

Read `sections.md` for full schemas and patch examples: `models` (default route, providers, price auto-update), `agent` (preferences, name, per-role routes/fallbacks/effort/tiers, compaction, tool review), `memory` (embedding, dream), `voice` (endpoint, preset, language, proxy, delegation, timeouts), `webSearch` (`off`/`model`/`tavily`/`exa`/`searxng`), `notifications` (base URL, desktop toggle, `telegram` upsert/remove), `retention` (`chatMaxTableBytes`), `schedules` (enable/disable), `skills` (`extraDirs`), `server` (`host`/`port`, restart required), `pinnedModels` (composer list), `mcp` (external `http`/`stdio` MCP servers).
