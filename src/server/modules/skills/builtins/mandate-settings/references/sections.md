# Mandate Settings Reference

Exact section shapes, field meanings, defaults, enums, and patch patterns for `settings`.

## `models`

- `models.default`: Fallback route inherited by most agent roles when they have no override.
  - `model`: `"<providerId>/<modelId>"`
  - `reasoningEffort`: `"provider-default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`
  - `serviceTier`: `""` (Default), `"priority"` (Fast), `"flex"`, or `"ultrafast"` (supported only on `openai`, `codex`, and `acp` with `preset: "codex"`; per-step `serviceTier` is available on `openai`, `codex`, `google`, `acp` `codex`, and `custom` models not on `"messages"`).
  - `modelFallbacks`: Ordered array of `"<providerId>/<modelId>"` strings or `{ model, reasoningEffort, serviceTier? }` objects tried automatically when the primary fails or is paused.
- `models.prices.autoUpdate` (boolean): Whether Mandate refreshes public model pricing catalogs automatically.
- `models.providers` (read via `get`, mutated ONLY via `create_provider` / `update_provider` / `delete_provider`):
  - `name`: Unique display name (1–60 chars, single-line).
  - `type`: `"openai" | "custom" | "kilo" | "opencode-go" | "opencode" | "codex" | "cindy" | "google" | "acp"`
  - `baseURL`: Required for `"custom"`; defaults exist for `openai`, `kilo`, `opencode-go` (`https://opencode.ai/inference/go`), `opencode` (`https://opencode.ai/inference`), `google`; ignored/stripped on `codex`, `cindy`, and `acp`.
  - `billing`: `"usage"` (pay-per-use; default for API providers including `opencode`), `"plan"` (subscription/included; default for `codex`, `cindy`, `opencode-go`, `acp`), or `"free"`.
  - `proxy` (non-ACP providers): `""` or `null` = system default, `"direct"` = bypass host proxy env vars, or `http://`, `https://`, `socks5://`, `socks5h://` URL. If the URL includes `user:pass@`, pass it via `proxySecret` instead of `proxy`. Omitting `proxy` on `update_provider` preserves the existing proxy and credentials.
  - `organizationId`: Optional organization ID (preserved and sent on `kilo`, `opencode-go`, and `opencode`; ignored/stripped on other provider types).
  - `serviceTier`: Provider-wide default tier on `codex` and `acp` (`preset: "codex"`) (`""`, `"priority"`, `"flex"`; `"ultrafast"` is per-step only).
  - `quotaPauseBelowPercent` (`1..99`, optional, quota-capable providers only: `cindy`, `opencode-go`, and ACP `agy`/`grok`/`codex` with `openai` account): Default minimum remaining quota %. Whenever any quota window drops below this %, models inheriting the default automatically pause and fall back until quota recovers (`null` clears).
  - `models`: Full replacement array of model capability entries (for incremental edits on `update_provider`, prefer `upsertModels: [{ id, ... }]` and/or `removeModels: ["model-id"]` instead of `models`, which preserves untouched models and untouched fields on updated models):
    - `id` (string, required)
    - `input`: Non-empty array of `"text" | "image" | "audio" | "video" | "document"` (default `["text", "image"]` when omitted or `null`; empty `[]` is rejected). Omit `input` or copy from `list_models`/`probe_models` for chat models — only pass `["text"]` for strictly text-only or non-chat (`embedding`/`decision`) models.
    - `enabled` (boolean, optional; `false` disables the model in chat/routing/memory pickers while keeping its saved settings; omitted or `true` means enabled)
    - `supportsReasoning` (boolean, optional)
    - `protocol` (`"responses" | "chat" | "messages"`, optional, `"custom"` and `"cindy"` chat models only; omitted means `"responses"` on `"custom"`, or automatic detection on `"cindy"`)
    - `kind` (`"decision" | "embedding"`, optional; `"decision"` on `"custom"` or `"cindy"` marks a fast OpenRouter Decisions classifier; `"embedding"` on `"openai"`, `"custom"`, `"google"`, `"cindy"`, `"opencode-go"`, or `"opencode"` marks a vector embedding model for Memory search)
    - `price`: Either `{ as: "litellm:..." | "models.dev:..." | "openrouter:..." }` or `{ input, output, cacheRead?, cacheWrite?, cacheWrite1h? }` (USD per 1M tokens)
    - `contextWindowTokens` (`10000..100000000`, optional, native chat models only): Model context window in tokens. When set, automatic compaction triggers at `min(compressionThresholdTokens, floor(contextWindowTokens * 0.9))`; omitted uses `compressionThresholdTokens`.
    - `quotaPauseBelowPercent` (`0..99`, optional, quota-capable providers only): Per-model low-quota auto-pause override; omitted inherits the provider default, `0` disables auto-pause for this model, and `1..99` overrides the threshold.
  - `acp` (only for `type: "acp"`):
    - `preset`: `"agy" | "droid" | "codex" | "grok" | "custom"`
    - `command` (string) and `args` (`string[]`): CLI executable and arguments (presets supply standard defaults if omitted).
    - `appDataDir`: Isolated relative folder name under `~/.gemini/` for `preset: "agy"` (default `"mandate-acp"`; cannot be `"antigravity-cli"` or contain slashes). Note: `agy` only allows first-party `gemini*` model IDs.
    - `modelProvider`: Configured Codex `model_provider` ID for `preset: "codex"` (default `"openai"`).
    - `clientName`: Optional custom Client ID (`clientInfo.name`) sent during the Codex app-server `initialize` handshake (1–128 non-whitespace printable chars; empty or `"mandate"` uses the default `"mandate"`).
    - `env`: Optional non-sensitive `Record<string, string>` merged into the CLI subprocess. Reserved keys `HOME`, `MANDATE_MCP_TOKEN`, and `MANDATE_DATA_DIR` cannot be overridden.

## `agent`

### Identity and preferences
- `personalAgentName` (string): Display name of the personal agent (`""` until named).
- `preferences` (string): Global user preferences injected into agent prompts.

### Model routing and inheritance
Each route field accepts `"<providerId>/<modelId>"`, `{ model, reasoningEffort, serviceTier? }`, or `null`. To reset a role completely back to its inherited route (`modelOverrides.<role>: false`), pass `null` for **both** `<role>Model` and `<role>ModelFallbacks` (keeping an explicit `<role>ModelFallbacks`, even `[]`, still counts as an explicit override). Matching `*Fallbacks` arrays take an ordered list of selections or `null` to clear:
- `personalModel` / `personalModelFallbacks`: Personal agent (inherits `models.default`).
- `managerModel` / `managerModelFallbacks`: Thread manager agents (inherits `models.default`).
- `workerModel` / `workerModelFallbacks`: Thread worker agents (inherits `models.default`).
- `voiceAssistantModel` / `voiceAssistantModelFallbacks`: Tool-using assistant backing `voice.delegationMode: "client"` (non-ACP chat models only; inherits `models.default` with ACP steps filtered out).
- `dreamModel` / `dreamModelFallbacks`: Background memory dreaming / consolidation (inherits `models.default`).
- `fastModel` / `fastModelFallbacks`: Shared fast-tasks tier for memory extraction and personal page updates (unset -> extraction inherits `models.default`; page updates inherit Personal agent's route).
- `decisionModel`: Optional fast classifier (`kind: "decision"`) tried first for quick judgements/screening. Never inherits `models.default`.
- `judgementLlmModel` / `judgementLlmModelFallbacks`: Optional fast non-ACP chat model for quick judgements and tool-call safety review. Never inherits `models.default` unless `judgementLlmFollowFast` is `true`.
- `judgementLlmFollowFast` (boolean): When `true` (and no explicit `judgementLlmModel` is set), derives the Judgement LLM chain from `fastModel` (or `models.default` if unset), filtering to non-ACP chat models at `low` reasoning effort.

### Context compaction
- `compressionThresholdTokens` (`>= 1000`, default `450000`): Global ceiling for automatic conversation compaction (models with a configured or ACP-reported context window compact at `min(compressionThresholdTokens, floor(window * 0.9))`).
- `idleCompactionEnabled` (boolean): Compact idle threads shortly before their provider prompt cache expires, while cache reads are still warm.
- `idleCompactionMinTokens` (`>= 1000`, default `200000`): Minimum context size before idle compaction will run.

### Tool-call safety review (high-risk)
- `toolReviewEnabled` (boolean): Enables automatic second-look screening of high-risk agent tool calls. Requires a non-ACP Judgement LLM (`judgementLlmModel`, `judgementLlmModelFallbacks`, or `judgementLlmFollowFast: true` resolving to at least one non-ACP chat model); `decisionModel` only assists fast screening and does not satisfy the second-look requirement. Turning it on without a Judgement LLM is refused, and removing the last Judgement LLM turns it off automatically.
- `toolReviewRules` (string): Extra user rules guiding what the tool-call reviewer should allow or block.

## `memory`

- `memory.embedding.model` (string or `null`): `"<providerId>/<modelId>"` used for semantic memory search.
- `memory.dream.enabled` (boolean): Enables scheduled background memory consolidation (Dream runs).

## `voice`

- `provider` (`"openai" | "qwen"`): Active live voice provider. Per-provider saved settings live under `profiles.openai` and `profiles.qwen`, so switching providers keeps each provider's API key, endpoint, model, voice, proxy, and delegation config intact. Flat fields patched on `voice` apply to the active provider.
- OpenAI Live (`provider: "openai"`): `endpoint` (`"openai" | "azure" | "custom"`), `baseURL` (custom/Azure endpoint), `deployment` (Azure deployment name), `model` (default `"gpt-live-1"`), `voice` (`"marin" | "cedar" | "alloy" | "ash" | "ballad" | "coral" | "echo" | "sage" | "shimmer" | "verse"`, default `"marin"`), `delegationReasoningEffort` (`ReasoningEffort`).
- Qwen Live (`provider: "qwen"`): `region` (`"cn-beijing" | "ap-southeast-1" | "custom"`, default `"cn-beijing"`), `workspaceId` (DashScope Model Studio workspace ID, e.g. `"ws-..."`), `baseURL` (used when `region: "custom"`), `model` (default `"qwen-audio-4.0-realtime-preview"` full-duplex; fallback `"qwen-audio-3.1-realtime-flash"` server VAD), `voice` (`"yunshu" | "zhixia" | "xiaoman" | "wanfeng" | "qingyou" | "poxiao" | "maiya" | "wulong" | "xuesong"` or custom voice ID, default `"yunshu"`). Prefer `delegationMode: "responses"` (e.g. `delegationModel: "qwen3.8-flash"`) with `qwen-audio-4.0-realtime-preview` so tool and lookup replies are spoken automatically; `delegationMode: "client"` speaks proactively on `qwen-audio-3.1-realtime-flash`.
- `language`: `"auto"` or language name (`"English"`, `"Simplified Chinese"`, `"Traditional Chinese"`, `"Japanese"`, `"Korean"`, etc.), shared across providers.
- `proxy`: `""` / `null` (system default), `"direct"`, or proxy URL (use `secretRefs: [{ path: "voice.proxy", secretName }]` or `voice.profiles.<provider>.proxy` if credentialed).
- `apiKey`: Write-only; inject via `secretRefs: [{ path: "voice.apiKey", secretName }]` (or `voice.profiles.<provider>.apiKey`), or remove with `clearApiKey: true`.
- `delegationMode`: `"client"` (delegates reasoning/tools to Mandate's `voiceAssistantModel` route) or `"responses"` (server-side Responses delegation — OpenAI/Azure Responses or DashScope backend model such as `"qwen3.8-flash"` / `"qwen4-max"`).
- `delegationModel` (string), `delegationWebSearch` (boolean): Used when `delegationMode` is `"responses"`.
- `maxSessionMs` (`>= 0`): Maximum voice call session length in milliseconds (`0` = no limit).

## `webSearch`

- `webSearch.use`: `"off"` or a search kind ID: `"model"`, `"tavily"`, `"exa"`, `"searxng"`.
- `webSearch.kinds`: Patch object keyed by kind ID (`Record<kindId, Record<fieldKey, string | null>>`). Omitted kinds are kept; `null` clears a field.
  - `model`: `{ model: "<providerId>/<modelId>", api: "model" | "responses" | "messages", effort: <ReasoningEffort> }` (model must use Responses or Messages API).
  - `tavily`: Secret field `apiKey` -> inject via `secretRefs: [{ path: "webSearch.kinds.tavily.apiKey", secretName }]`.
  - `exa`: Secret field `apiKey` -> inject via `secretRefs: [{ path: "webSearch.kinds.exa.apiKey", secretName }]`.
  - `searxng`: `{ address: "https://search.example.com" }`.

## `notifications`

- `linkBase` (string or `null`): Public `http(s)://…` URL prefix used for deep links inside push notifications; `""` or `null` clears it.
- `desktopApp` (boolean): Whether the desktop app shows native notifications.
- `upsert`: Array of `{ id?, kind, name, enabled, includeText, values }` entries (omit `id` to create a new channel; keep `id` to update).
  - Supported `kind`: `"telegram"`, with `values: { chatId: "<id>" }` and secret `botToken` injected via `secretRefs: [{ path: "notifications.upsert.0.values.botToken", secretName }]`.
- `remove`: Array of channel `id` strings to delete.

## `retention`, `schedules`, `skills`, `server`, `pinnedModels`

- `retention.chatMaxTableBytes` (`>= 1048576`, default `2147483648` = 2 GiB): Target SQLite cap for chat history before age-based pruning trims old tool outputs/payloads. (`chatToolResultHeadChars` is shown on `get` but cannot be patched here.)
- `schedules.enabled` (boolean): Global switch for running scheduled check scripts.
- `skills.extraDirs` (`string[]` or `null`): Extra skill directories (supports `~/` or paths relative to Mandate's data dir).
- `server.host` (string) and `server.port` (`0..65535`): Listen address and port. High-risk (`confirmedByUser: true`) and always sets `restartRequired: true`.
- `pinnedModels`: Read via `get` (`section: "pinnedModels"` or `"all"`), updated via `set_pinned_models`.

## `mcp`

Read via `get` (`section: "mcp"` or `"all"`), mutated via `create_mcp`, `update_mcp`, `delete_mcp`, and tested via `check_mcp`. External MCP servers are immediately usable through the `mcp` tool once enabled and authenticated.

- `name` (string, required on `create_mcp`): Unique display name (1–60 chars, single-line).
- `transport` (`"http" | "stdio"`, required on `create_mcp`):
  - `"http"`: Streamable HTTP endpoint (`url` required, `http://` or `https://` without embedded credentials; legacy SSE is not supported). Optional `headers`, `proxy` (`""`, `"direct"`, or non-credentialed `http(s)/socks5(h)` URL), and `auth`.
  - `"stdio"`: Local subprocess (`command` required; optional `args: string[]`, `cwd`, `env`). Never pass plaintext secrets in `args` or sensitive `env` keys.
- `enabled` (boolean, default `true`): Whether agents can discover and call this server.
- `description` (string, max 300 chars): Short description shown to agents.
- `scopes` (`Array<"personal" | "manager" | "worker">`, default `["personal", "manager", "worker"]`): Which agent scopes can use this server.
- `disabledTools` (`string[]`): Per-server tool blacklist.
- `timeoutMs` (`1000..600000`, default `60000`): Per-call timeout in milliseconds.
- `headers` / `env`: Either `Record<string, string>` (replaces the whole map) or `Array<{ key, value?, keepExisting? }>`.
  - Sensitive keys (`auth`, `token`, `key`, `secret`, `password`, `cookie`, `credential`, `bearer`, `private`) only accept pure `{{secret:name}}` (or `Bearer {{secret:name}}`, etc.) — never plaintext values. You can omit sensitive entries so the user fills them in Settings → MCP, or reference a not-yet-saved `{{secret:name}}` (returned with a warning) and ask for it via `secrets` (`ask`).
  - On `update_mcp`, omitting `headers`/`env` preserves existing entries. When modifying headers/env on a server that already has user-entered raw secrets, use the array form with `{ key: "Authorization", keepExisting: true }` to keep untouched secrets intact.
- `auth` (HTTP servers only):
  - `{ type: "none" }` or `{ type: "headers" }`
  - `{ type: "oauth", oauthClientId?, clientSecret?, scopes?, callbackPort?, clearClientSecret? }`: Enables OAuth 2.1 (omit `oauthClientId`/`clientSecret` for Dynamic Client Registration). `clientSecret` accepts only `{{secret:name}}` (never plaintext). On `update_mcp`, omitting `clientSecret`, `scopes`, or `callbackPort` preserves saved values; pass `clearClientSecret: true` or `null` to clear. The user completes the browser sign-in flow in Settings → MCP.

## Example patches

Switch `dreamModel` (Dream & Skills) with reasoning effort:
```json
{
  "action": "update",
  "patch": {
    "agent": {
      "dreamModel": { "model": "prv_example/gpt-5.4", "reasoningEffort": "medium" }
    }
  }
}
```

Create a Custom API provider using a saved API key and proxy secret:
```json
{
  "action": "create_provider",
  "provider": {
    "name": "Example Gateway",
    "type": "custom",
    "baseURL": "https://api.example.com/v1",
    "billing": "usage",
    "apiKeySecret": "example_gateway_key",
    "proxySecret": "corp_proxy_url",
    "models": [
      { "id": "example-pro", "input": ["text", "image"], "supportsReasoning": true }
    ]
  }
}
```

Add a Telegram notification channel using a saved bot token:
```json
{
  "action": "update",
  "patch": {
    "notifications": {
      "upsert": [
        {
          "kind": "telegram",
          "name": "My Telegram",
          "enabled": true,
          "includeText": true,
          "values": { "chatId": "123456789" }
        }
      ]
    }
  },
  "secretRefs": [
    { "path": "notifications.upsert.0.values.botToken", "secretName": "telegram_bot_token" }
  ]
}
```

Add an external Streamable HTTP MCP server (user can later sign in or configure secrets in Settings → MCP):
```json
{
  "action": "create_mcp",
  "mcp": {
    "name": "DeepWiki",
    "transport": "http",
    "url": "https://mcp.deepwiki.com/mcp",
    "description": "Public GitHub repo documentation lookup",
    "scopes": ["personal", "manager", "worker"]
  }
}
```
