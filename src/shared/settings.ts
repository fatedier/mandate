type SettingOption<T extends string = string> = {
  value: T;
  label: string;
};

import type { ModelPriceSetting, ProviderBilling } from "./api/pricing.js";

export const PROVIDER_TYPE_VALUES = [
  "openai",
  "custom",
  "kilo",
  "opencode-go",
  "opencode",
  "codex",
  "cindy",
  "google",
  "acp"
] as const;
export type ProviderType = (typeof PROVIDER_TYPE_VALUES)[number];

/** Whether a provider type is an OpenCode inference gateway (`opencode-go` subscription or `opencode` Console). */
export function isOpenCodeProviderType(type: string | undefined): type is "opencode-go" | "opencode" {
  return type === "opencode-go" || type === "opencode";
}

/** Whether a provider type supports an optional organization ID header (`kilo`, `opencode-go`, `opencode`). */
export function providerSupportsOrganizationId(type: string | undefined): boolean {
  return type === "kilo" || isOpenCodeProviderType(type);
}

/** Maximum length for a provider's user-facing display name. */
export const PROVIDER_DISPLAY_NAME_MAX = 60;

/** Trims, NFC-normalizes, and validates a provider's user-facing display name
 *  (single-line, 1..60 characters, no ASCII control characters). Returns null if invalid. */
export function normalizeProviderDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().normalize("NFC");
  if (!trimmed || trimmed.length > PROVIDER_DISPLAY_NAME_MAX) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/** Unicode-aware case-folded uniqueness key for provider display names.
 *  Uses a lower->upper->lower roundtrip on NFC text so multi-character and
 *  contextual folds (`Straße`/`STRASSE`, `ß`/`ẞ`, `Σ`/`σ`/`ς`) collapse identically. */
export function providerDisplayNameKey(name: string): string {
  return name.trim().normalize("NFC").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

export const ACP_PRESET_VALUES = ["agy", "droid", "codex", "grok", "custom"] as const;
export type AcpPreset = (typeof ACP_PRESET_VALUES)[number];

/** Isolated default app-data-dir name under ~/.gemini/ for Antigravity ACP. */
export const ACP_AGY_DEFAULT_APP_DATA_DIR = "mandate-acp";

/** Default Codex `model_provider` id used by the `codex` app-server preset. */
export const ACP_CODEX_DEFAULT_MODEL_PROVIDER = "openai";

/** Default `clientInfo.name` sent during the Codex app-server `initialize` handshake. */
export const ACP_CODEX_DEFAULT_CLIENT_NAME = "mandate";

/** Maximum length for a custom Codex app-server Client ID (`clientInfo.name`). */
export const ACP_CODEX_CLIENT_NAME_MAX = 128;

export interface AcpProviderConfig {
  /** Built-in preset ("agy" | "droid" | "codex" | "grok") or custom command ("custom"). */
  preset?: AcpPreset;
  /** Executable to launch (e.g. "agy", "droid", "codex", "grok"). */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
  /** Isolated relative app-data-dir name for the agy preset (under ~/.gemini/). */
  appDataDir?: string;
  /** Configured Codex `model_provider` id for the codex app-server preset (e.g. "openai" or a custom provider in ~/.codex/config.toml). */
  modelProvider?: string;
  /** Optional custom `clientInfo.name` sent during the Codex app-server `initialize` handshake (defaults to `"mandate"`). */
  clientName?: string;
  /** Optional non-sensitive environment variables merged into the spawned CLI process. */
  env?: Record<string, string>;
}

/** Safe Codex `model_provider` identifier (no whitespace, slashes, TOML syntax, or leading dash). */
export function isValidCodexIdentifier(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  return /^[A-Za-z0-9._-]+$/.test(trimmed);
}

/** Safe Codex app-server `clientInfo.name` identifier (single non-empty printable token, max 128 chars, no whitespace or control characters). */
export function isValidCodexClientName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > ACP_CODEX_CLIENT_NAME_MAX) return false;
  return !/[\s\u0000-\u001f\u007f]/.test(trimmed);
}

/** Whether an ACP/CLI provider supports subscription quota lookup (Antigravity `agy`, Grok `grok`, or Codex `openai` ChatGPT account). */
export function supportsAcpQuota(acp?: Partial<AcpProviderConfig> | null): boolean {
  if (!acp) return false;
  if (acp.preset === "agy" || acp.preset === "grok") return true;
  if (acp.preset === "codex") {
    const mp = acp.modelProvider?.trim();
    return !mp || mp === ACP_CODEX_DEFAULT_MODEL_PROVIDER;
  }
  return false;
}

/** Whether a provider supports live subscription quota lookup (`cindy`, `opencode-go`, or quota-capable ACP preset). */
export function providerSupportsQuota(
  provider?: { type?: string; acp?: Partial<AcpProviderConfig> | null } | null
): boolean {
  if (!provider) return false;
  if (provider.type === "cindy" || provider.type === "opencode-go") return true;
  return provider.type === "acp" && supportsAcpQuota(provider.acp);
}

/** Explicit proxy value that bypasses host/process proxy environment variables. */
export const PROVIDER_PROXY_DIRECT = "direct" as const;

export const PROVIDER_PROXY_PROTOCOLS = ["http:", "https:", "socks5:", "socks5h:"] as const;

const PROVIDER_PROXY_PROTOCOL_SET: ReadonlySet<string> = new Set(PROVIDER_PROXY_PROTOCOLS);

export type ProviderProxyMode = "system" | "direct" | "custom";

/** Normalizes a provider proxy value: "" (system default), "direct", or a trimmed proxy URL. */
export function normalizeProviderProxy(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase() === PROVIDER_PROXY_DIRECT) return PROVIDER_PROXY_DIRECT;
  return trimmed;
}

/** Whether a provider proxy value is empty (system default), "direct", or a valid
 *  HTTP(S) / SOCKS5(h) proxy URL with optional RFC 1929-sized credentials. */
export function isValidProviderProxy(value: string): boolean {
  const normalized = normalizeProviderProxy(value);
  if (!normalized || normalized === PROVIDER_PROXY_DIRECT) return true;
  if (/[\s\u0000-\u001f\u007f]/.test(normalized)) return false;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (!PROVIDER_PROXY_PROTOCOL_SET.has(parsed.protocol)) return false;
  const rawHost = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  if (!rawHost) return false;
  if (parsed.pathname && parsed.pathname !== "/") return false;
  if (parsed.search || parsed.hash) return false;
  if (parsed.port) {
    if (!/^\d+$/.test(parsed.port)) return false;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  if (parsed.username || parsed.password) {
    try {
      const user = decodeURIComponent(parsed.username);
      const pass = decodeURIComponent(parsed.password);
      if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
        const encoder = new TextEncoder();
        if (encoder.encode(user).byteLength > 255 || encoder.encode(pass).byteLength > 255) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** Returns a safe display proxy string with any embedded userinfo stripped,
 *  plus whether credentials were present. */
export function sanitizeProviderProxy(
  value: string | undefined
): { proxy: string; proxyAuthConfigured: boolean } {
  const normalized = normalizeProviderProxy(value);
  if (!normalized) return { proxy: "", proxyAuthConfigured: false };
  if (normalized === PROVIDER_PROXY_DIRECT) return { proxy: PROVIDER_PROXY_DIRECT, proxyAuthConfigured: false };
  try {
    const parsed = new URL(normalized);
    const hasAuth = Boolean(parsed.username || parsed.password);
    const clean = new URL(parsed.toString());
    clean.username = "";
    clean.password = "";
    return {
      proxy: clean.toString().replace(/\/$/, ""),
      proxyAuthConfigured: hasAuth
    };
  } catch {
    return { proxy: "", proxyAuthConfigured: false };
  }
}

export function providerProxyModeOf(value: string | undefined): ProviderProxyMode {
  const normalized = normalizeProviderProxy(value);
  if (!normalized) return "system";
  if (normalized === PROVIDER_PROXY_DIRECT) return "direct";
  return "custom";
}

/** Safe isolated relative directory name under ~/.gemini/ (no slashes, traversal, or reserved antigravity-cli dir). */
export function isValidAcpAppDataDir(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.toLowerCase() === "antigravity-cli") return false;
  return /^[A-Za-z0-9._-]+$/.test(trimmed);
}

/** Environment variable names that ACP provider config must not override. */
export const ACP_RESERVED_ENV_KEYS = ["HOME", "MANDATE_MCP_TOKEN", "MANDATE_DATA_DIR"] as const;

const ACP_RESERVED_ENV_KEY_SET: ReadonlySet<string> = new Set(ACP_RESERVED_ENV_KEYS);

/** Whether an environment variable name is valid and non-reserved for ACP providers. */
export function isValidAcpEnvKey(key: string): boolean {
  const trimmed = key.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return false;
  return !ACP_RESERVED_ENV_KEY_SET.has(trimmed.toUpperCase());
}

/** Whether an environment variable value is safe for single-line KEY=VALUE round-trips. */
export function isValidAcpEnvValue(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

/** Formats non-sensitive ACP environment variables as sorted KEY=VALUE lines. */
export function formatAcpEnv(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .filter(([key, value]) => isValidAcpEnvKey(key) && isValidAcpEnvValue(value))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

/** Parses newline-separated KEY=VALUE lines into a sorted non-sensitive env record. */
export function parseAcpEnv(input: string): { env: Record<string, string>; error?: string } {
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const rawLine of input.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const eq = rawLine.indexOf("=");
    if (eq <= 0) {
      return { env: {}, error: "Each environment line must use KEY=VALUE format." };
    }
    const key = rawLine.slice(0, eq).trim();
    const value = rawLine.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { env: {}, error: `Invalid environment variable name: ${key}` };
    }
    if (ACP_RESERVED_ENV_KEY_SET.has(key.toUpperCase())) {
      return { env: {}, error: `${key} cannot be overridden in ACP environment settings.` };
    }
    if (!isValidAcpEnvValue(value)) {
      return { env: {}, error: `Invalid value for environment variable ${key}.` };
    }
    if (seen.has(key)) {
      return { env: {}, error: `Duplicate environment variable: ${key}` };
    }
    seen.add(key);
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return { env: Object.fromEntries(entries) };
}

export function defaultAcpConfigForPreset(preset: AcpPreset): AcpProviderConfig {
  if (preset === "agy") {
    return {
      preset: "agy",
      command: "agy",
      args: [
        "acp",
        "--stdio",
        "--app-data-dir",
        ACP_AGY_DEFAULT_APP_DATA_DIR,
        "--include-default-customizations=false",
        "--disable-telemetry"
      ],
      appDataDir: ACP_AGY_DEFAULT_APP_DATA_DIR
    };
  }
  if (preset === "droid") {
    return {
      preset: "droid",
      command: "droid",
      args: ["acp"]
    };
  }
  if (preset === "codex") {
    return {
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: ACP_CODEX_DEFAULT_MODEL_PROVIDER
    };
  }
  if (preset === "grok") {
    return {
      preset: "grok",
      command: "grok",
      args: ["agent", "--no-leader", "--always-approve", "stdio"]
    };
  }
  return {
    preset: "custom",
    command: "",
    args: []
  };
}

/**
 * Ensures the `agy` preset's `--app-data-dir` CLI flag matches `appDataDir`.
 * Updates an existing `--app-data-dir <dir>` or `--app-data-dir=<dir>` token
 * in place, or appends `--app-data-dir <dir>` when absent.
 */
export function reconcileAgyAppDataDirArgs(args: readonly string[], appDataDir: string): string[] {
  const dir = appDataDir.trim();
  if (!dir) return [...args];
  const out: string[] = [];
  let replaced = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--app-data-dir") {
      if (!replaced) {
        out.push("--app-data-dir", dir);
        replaced = true;
      }
      if (i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
        i++;
      }
      continue;
    }
    if (arg.startsWith("--app-data-dir=")) {
      if (!replaced) {
        out.push(`--app-data-dir=${dir}`);
        replaced = true;
      }
      continue;
    }
    out.push(arg);
  }
  if (!replaced) {
    out.push("--app-data-dir", dir);
  }
  return out;
}

/**
 * Lossless shell-style formatting of an argv array into a single input string
 * so arguments containing spaces or quotes round-trip cleanly through forms.
 */
export function formatAcpArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg === "") return '""';
      if (/^[^\s"'\\]+$/.test(arg)) return arg;
      return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    })
    .join(" ");
}

/**
 * Parses a shell-style argument string (supporting single quotes, double
 * quotes, and backslash escapes) back into an argv array.
 */
export function parseAcpArgs(input: string): string[] {
  const result: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        current += input[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        result.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += input[++i]!;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) result.push(current);
  return result;
}

/** Whether a model ID is allowed for the given ACP preset.
 *  The `agy` preset is restricted to first-party Gemini models (filtering out
 *  third-party models such as Claude). Custom ACP presets allow any model ID. */
export function isAllowedAcpModelId(preset: AcpPreset | undefined, modelId: string): boolean {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return false;
  if (preset === "agy") {
    const bare = trimmed.startsWith("google/") ? trimmed.slice("google/".length) : trimmed;
    return bare === "gemini" || bare.startsWith("gemini-");
  }
  return true;
}

export const VOICE_PROVIDER_TYPE_VALUES = ["openai", "qwen"] as const;
export type VoiceProviderType = (typeof VOICE_PROVIDER_TYPE_VALUES)[number];

export const VOICE_QWEN_REGION_VALUES = ["cn-beijing", "ap-southeast-1", "custom"] as const;
export type VoiceQwenRegion = (typeof VOICE_QWEN_REGION_VALUES)[number];

/** DashScope Live WebSocket gateway model query parameter. */
export const QWEN_LIVE_GATEWAY_MODEL = "qwen-audio-3.1-live";
export const DEFAULT_OPENAI_VOICE_MODEL = "gpt-live-1";
export const DEFAULT_OPENAI_VOICE_PRESET = "marin";
export const DEFAULT_QWEN_VOICE_MODEL = "qwen-audio-4.0-realtime-preview";
export const DEFAULT_QWEN_VOICE_PRESET = "yunshu";
export const DEFAULT_QWEN_VOICE_DELEGATION_MODEL = "qwen3.8-flash";

/** Safe single DNS label for a DashScope Model Studio workspace ID (e.g. "ws-..."). */
export function isValidQwenWorkspaceId(value: string): boolean {
  const trimmed = value.trim();
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(trimmed);
}

/** Resolves the Qwen Live region from an explicit persisted value or falls back
 *  to `custom` when a custom WebSocket URL is set without a workspace ID. */
export function inferQwenVoiceRegion(qwen: {
  region?: string | null;
  workspaceId?: string | null;
  baseURL?: string | null;
}): VoiceQwenRegion {
  const explicit = typeof qwen.region === "string" ? qwen.region.trim().toLowerCase() : "";
  if (explicit === "cn-beijing" || explicit === "ap-southeast-1" || explicit === "custom") {
    return explicit;
  }
  const baseURL = typeof qwen.baseURL === "string" ? qwen.baseURL.trim() : "";
  const workspaceId = typeof qwen.workspaceId === "string" ? qwen.workspaceId.trim() : "";
  if (baseURL && !workspaceId) return "custom";
  return "cn-beijing";
}

/** Resolves the Qwen Live WebSocket URL for a saved region/workspace or custom
 *  endpoint, ensuring `?model=qwen-audio-3.1-live` is present on valid URLs.
 *  Returns "" when required connection info is missing or invalid. */
export function resolveQwenLiveWsUrl(qwen: {
  region?: string | null;
  workspaceId?: string | null;
  baseURL?: string | null;
}): string {
  const region = inferQwenVoiceRegion(qwen);
  if (region === "custom") {
    const raw = typeof qwen.baseURL === "string" ? qwen.baseURL.trim() : "";
    if (!raw) return "";
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol !== "wss:" && parsed.protocol !== "ws:") || !parsed.hostname) return "";
      if (!parsed.searchParams.has("model")) {
        parsed.searchParams.set("model", QWEN_LIVE_GATEWAY_MODEL);
      }
      return parsed.toString();
    } catch {
      return "";
    }
  }
  const workspaceId = typeof qwen.workspaceId === "string" ? qwen.workspaceId.trim() : "";
  if (!isValidQwenWorkspaceId(workspaceId)) return "";
  return `wss://${workspaceId}.${region}.maas.aliyuncs.com/api-ws/v1/live?model=${QWEN_LIVE_GATEWAY_MODEL}`;
}

/** The service tiers a model call can ask for; "" asks for none. */
export const SERVICE_TIER_VALUES = ["", "priority", "flex", "ultrafast"] as const;
export type ServiceTier = (typeof SERVICE_TIER_VALUES)[number];
/** The tiers a provider can set for all its steps: Ultrafast is a step's own,
 *  as only some models and plans take it. */
export const PROVIDER_SERVICE_TIER_VALUES = ["", "priority", "flex"] as const;

/** Why the tool-call review cannot be turned on: it holds calls back only on
 *  a second look, which requires a Judgement LLM. The server's refusal and Settings say it. */
export const TOOL_REVIEW_UNAVAILABLE = "Set a Judgement LLM in Routing first.";

export const REASONING_EFFORT_VALUES = [
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORT_VALUES)[number];

export const MODEL_INPUT_TYPE_VALUES = ["text", "image", "audio", "video", "document"] as const;
export type ModelInputType = (typeof MODEL_INPUT_TYPE_VALUES)[number];
/** The API Mandate speaks to a model when configurable (`openai-compatible`
 *  or `cindy`). Absent means `"responses"` on `openai-compatible`, or automatic
 *  detection on legacy `cindy` entries. */
export const MODEL_PROTOCOL_VALUES = ["responses", "chat", "messages"] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOL_VALUES)[number];

/** Maps a wire API (such as Cindy's catalog wire protocol) to a configurable
 *  Settings protocol. Native `gemini` wire APIs fall back to `"messages"`. */
export function cindyProtocolForWireApi(api: string | undefined): ModelProtocol | undefined {
  if (api === "responses" || api === "chat" || api === "messages") return api;
  if (api === "gemini") return "messages";
  return undefined;
}

/** Fallback protocol for a Cindy chat model when no live wire API is known. */
export function fallbackCindyModelProtocol(modelId: string): ModelProtocol {
  const lower = modelId.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (
    bare.startsWith("claude-")
    || bare.startsWith("opus")
    || bare.startsWith("sonnet")
    || bare.startsWith("haiku")
    || bare.startsWith("gemini-")
  ) {
    return "messages";
  }
  if (bare.startsWith("gpt-") || /^o[134](?:$|[-.])/.test(bare)) {
    return "responses";
  }
  return "chat";
}

/** Whether a route's step on this kind of connection takes a service tier of
 *  its own: the APIs that have the field (OpenAI's, a ChatGPT plan's, a custom
 *  provider's Responses and Chat Completions, Gemini's). A ChatGPT plan's step
 *  without one takes its provider's. */
export function stepTakesServiceTier(
  providerType: string,
  protocol?: ModelProtocol | null,
  acpPreset?: AcpPreset | null
): boolean {
  if (providerType === "openai" || providerType === "codex" || providerType === "google") return true;
  if (providerType === "acp" && acpPreset === "codex") return true;
  return providerType === "custom" && protocol !== "messages";
}

/** Whether this kind of connection has the tier: Ultrafast is OpenAI's own
 *  (its API, a ChatGPT plan, or Codex CLI app-server), and only some models and plans take it. */
export function serviceTierTaken(
  providerType: string,
  tier: string,
  acpPreset?: AcpPreset | null
): boolean {
  return (
    tier !== "ultrafast" ||
    providerType === "openai" ||
    providerType === "codex" ||
    (providerType === "acp" && acpPreset === "codex")
  );
}
/** A model takes text and images unless its entry or its provider's list says
 *  otherwise. */
export const DEFAULT_MODEL_INPUTS: readonly ModelInputType[] = ["text", "image"];

export const DEFAULT_COMPRESSION_THRESHOLD_TOKENS = 450000;
/** Maximum share of a model's context window before automatic compaction runs
 *  (leaves headroom for multi-step tool turns and compacts ahead of CLI/API limits). */
export const MODEL_CONTEXT_WINDOW_COMPACTION_RATIO = 0.9;
/** Idle compaction leaves threads smaller than this as they are. */
export const DEFAULT_IDLE_COMPACTION_MIN_TOKENS = 200000;

export const PROVIDER_BASE_URL_DEFAULTS: Record<ProviderType, { baseURL: string }> = {
  openai: { baseURL: "https://api.openai.com/v1" },
  custom: { baseURL: "" },
  kilo: { baseURL: "https://api.kilo.ai/api/gateway" },
  "opencode-go": { baseURL: "https://opencode.ai/inference/go" },
  opencode: { baseURL: "https://opencode.ai/inference" },
  codex: { baseURL: "https://api.openai.com/v1" },
  cindy: { baseURL: "" },
  google: { baseURL: "https://generativelanguage.googleapis.com/v1beta" },
  acp: { baseURL: "" }
};

export const PROVIDER_DEFAULT_MODEL_IDS: Record<ProviderType, string> = {
  openai: "gpt-4.1-mini",
  custom: "",
  kilo: "kilo-auto/balanced",
  // OpenCode Go and Console models are fetched from /v1/models.
  "opencode-go": "",
  opencode: "",
  // A ChatGPT plan's models are the ones its sign-in lists.
  codex: "",
  // Cindy's models are listed dynamically from the signed-in account.
  cindy: "",
  google: "gemini-2.5-flash",
  // An ACP agent's models come from probing the CLI session.
  acp: ""
};

export const SETTINGS_NUMBER_LIMITS = {
  server: {
    port: { min: 0, max: 65535 }
  },
  agent: {
    compressionThresholdTokens: { min: 1000 },
    idleCompactionMinTokens: { min: 1000 }
  },
  models: {
    contextWindowTokens: { min: 10_000, max: 100_000_000 },
    quotaPauseBelowPercent: { min: 1, max: 99 }
  },
  voice: {
    maxSessionMs: { min: 0 }
  },
  retention: {
    // Under a megabyte every real database is over it for good, which turns
    // the age-gated pass into "shorten everything".
    chatMaxTableBytes: { min: 1024 * 1024 }
  }
} as const;

/** The chat history limit when the config file names none. */
export const DEFAULT_CHAT_MAX_TABLE_BYTES = 2 * 1024 * 1024 * 1024;

export const SERVICE_TIER_OPTIONS: ReadonlyArray<SettingOption<ServiceTier>> = [
  { value: "", label: "Default" },
  { value: "priority", label: "Fast" },
  { value: "flex", label: "Flex" },
  { value: "ultrafast", label: "Ultrafast" }
];

/** The tiers a step on this kind of connection can choose. */
export function serviceTierOptionsFor(
  providerType: string,
  acpPreset?: AcpPreset | null
): ReadonlyArray<SettingOption<ServiceTier>> {
  return SERVICE_TIER_OPTIONS.filter((option) => serviceTierTaken(providerType, option.value, acpPreset));
}

/** A ChatGPT plan's tier for all its steps: Ultrafast is chosen per step,
 *  since a plan takes it on some models only. */
export const PROVIDER_SERVICE_TIER_OPTIONS: ReadonlyArray<SettingOption<ServiceTier>> =
  SERVICE_TIER_OPTIONS.filter((option) => option.value !== "ultrafast");

export const REASONING_EFFORT_OPTIONS: ReadonlyArray<SettingOption<ReasoningEffort>> = [
  { value: "provider-default", label: "Provider default" },
  { value: "none", label: "None" },
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Xhigh" },
  { value: "max", label: "Max" }
];

export const VOICE_ENDPOINT_VALUES = ["openai", "azure", "custom"] as const;
export type VoiceEndpointMode = (typeof VOICE_ENDPOINT_VALUES)[number];

export const VOICE_DELEGATION_MODE_VALUES = ["client", "responses"] as const;
export type VoiceDelegationMode = (typeof VOICE_DELEGATION_MODE_VALUES)[number];

/** Default Responses delegation model suggested when enabling server-side delegation. */
export const DEFAULT_VOICE_DELEGATION_MODEL = "gpt-6-luna";

/** Resolves the voice endpoint mode from an explicit persisted value or falls
 *  back to legacy URL/deployment inference for older configs without `endpoint`. */
export function inferVoiceEndpointMode(voice: {
  endpoint?: string | null;
  baseURL?: string | null;
  deployment?: string | null;
}): VoiceEndpointMode {
  const explicit = typeof voice.endpoint === "string" ? voice.endpoint.trim().toLowerCase() : "";
  const baseURL = typeof voice.baseURL === "string" ? voice.baseURL.trim() : "";
  const deployment = typeof voice.deployment === "string" ? voice.deployment.trim() : "";
  if (explicit === "azure" || explicit === "custom") return explicit;
  if (explicit === "openai" && !baseURL && !deployment) return "openai";
  if (baseURL.toLowerCase().includes(".azure.com") || Boolean(deployment)) return "azure";
  if (baseURL) return "custom";
  return "openai";
}

export const VOICE_PRESET_OPTIONS: ReadonlyArray<SettingOption> = [
  { value: "marin", label: "marin — warm, balanced (default)" },
  { value: "cedar", label: "cedar — calm, steady" },
  { value: "alloy", label: "alloy — neutral" },
  { value: "ash", label: "ash — crisp" },
  { value: "ballad", label: "ballad — expressive" },
  { value: "coral", label: "coral — bright" },
  { value: "echo", label: "echo — resonant" },
  { value: "sage", label: "sage — clear" },
  { value: "shimmer", label: "shimmer — soft" },
  { value: "verse", label: "verse — conversational" }
];

export const QWEN_VOICE_REGION_OPTIONS: ReadonlyArray<SettingOption<VoiceQwenRegion>> = [
  { value: "cn-beijing", label: "Beijing (cn-beijing)" },
  { value: "ap-southeast-1", label: "Singapore (ap-southeast-1)" },
  { value: "custom", label: "Custom URL" }
];

export const QWEN_VOICE_MODEL_OPTIONS: ReadonlyArray<SettingOption> = [
  { value: "qwen-audio-4.0-realtime-preview", label: "qwen-audio-4.0-realtime-preview — full-duplex (default)" },
  { value: "qwen-audio-3.1-realtime-flash", label: "qwen-audio-3.1-realtime-flash — server VAD (stable)" }
];

export const QWEN_VOICE_PRESET_OPTIONS: ReadonlyArray<SettingOption> = [
  { value: "yunshu", label: "yunshu — 云舒 (default)" },
  { value: "zhixia", label: "zhixia — 知夏 (recommended)" },
  { value: "xiaoman", label: "xiaoman — 小满" },
  { value: "wanfeng", label: "wanfeng — 晚风" },
  { value: "qingyou", label: "qingyou — 青柚" },
  { value: "poxiao", label: "poxiao — 破晓" },
  { value: "maiya", label: "maiya — 麦芽" },
  { value: "wulong", label: "wulong — 乌龙" },
  { value: "xuesong", label: "xuesong — 雪松" }
];

export const VOICE_LANGUAGE_OPTIONS: ReadonlyArray<SettingOption> = [
  { value: "auto", label: "Automatic" },
  { value: "English", label: "English" },
  { value: "Simplified Chinese", label: "简体中文 (Simplified Chinese)" },
  { value: "Traditional Chinese", label: "繁體中文 (Traditional Chinese)" },
  { value: "Japanese", label: "日本語 (Japanese)" },
  { value: "Korean", label: "한국어 (Korean)" },
  { value: "Spanish", label: "Español (Spanish)" },
  { value: "French", label: "Français (French)" },
  { value: "German", label: "Deutsch (German)" },
  { value: "Portuguese", label: "Português (Portuguese)" },
  { value: "Russian", label: "Русский (Russian)" },
  { value: "Italian", label: "Italiano (Italian)" },
  { value: "Arabic", label: "العربية (Arabic)" },
  { value: "Hindi", label: "हिन्दी (Hindi)" },
  { value: "Vietnamese", label: "Tiếng Việt (Vietnamese)" },
  { value: "Thai", label: "ภาษาไทย (Thai)" },
  { value: "Indonesian", label: "Bahasa Indonesia (Indonesian)" },
  { value: "Dutch", label: "Nederlands (Dutch)" },
  { value: "Turkish", label: "Türkçe (Turkish)" },
  { value: "Polish", label: "Polski (Polish)" }
];

export const MODEL_KIND_VALUES = ["decision", "embedding"] as const;
export type ModelKind = (typeof MODEL_KIND_VALUES)[number];

export const DECISION_PROVIDER_TYPES = ["custom", "cindy"] as const satisfies readonly ProviderType[];
export const EMBEDDING_PROVIDER_TYPES = ["openai", "custom", "google", "cindy", "opencode-go", "opencode"] as const satisfies readonly ProviderType[];

const DECISION_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(DECISION_PROVIDER_TYPES);
const EMBEDDING_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(EMBEDDING_PROVIDER_TYPES);

export function providerSupportsDecision(providerType: string | undefined): boolean {
  return Boolean(providerType && DECISION_PROVIDER_TYPE_SET.has(providerType));
}

export function providerSupportsEmbedding(providerType: string | undefined): boolean {
  return Boolean(providerType && EMBEDDING_PROVIDER_TYPE_SET.has(providerType));
}

/** Conservative model-id heuristic for OpenAI-shaped `/models` endpoints that
 *  do not return an explicit `mode` or `output_modalities` field. */
const EMBEDDING_MODEL_ID_RE =
  /(?:^|[/:_-])(?:text-)?embeddings?(?:$|[/:_.-])|(?:^|[/:_-])(?:nomic|mxbai|mistral|voyage|snowflake-arctic|cohere|jina)-embed(?:$|[/:_.-])|(?:^|[/:_-])embed-(?:english|multilingual|text)(?:$|[/:_.-])|(?:^|[/:_-])bge-m3(?:$|[/:_.-])/i;

export function isLikelyEmbeddingModelId(modelId: string): boolean {
  return EMBEDDING_MODEL_ID_RE.test(modelId);
}

export const DECISION_SCREEN_TASK_VALUES = ["monitor_check", "tool_review"] as const;
export type DecisionScreenTask = (typeof DECISION_SCREEN_TASK_VALUES)[number];

export function isValidProviderQuotaPausePercent(value: unknown): value is number {
  const { min, max } = SETTINGS_NUMBER_LIMITS.models.quotaPauseBelowPercent;
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Model-level override: `0` explicitly disables auto-pause (ignoring any account default),
 *  while `1..99` overrides the threshold for this model. */
export function isValidModelQuotaPausePercent(value: unknown): value is number {
  const { max } = SETTINGS_NUMBER_LIMITS.models.quotaPauseBelowPercent;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

export interface EffectiveQuotaPauseThreshold {
  threshold: number | null;
  source: "account" | "model" | "off" | "none";
}

/** Resolves the active low-quota auto-pause threshold for a model:
 *  model `0` disables even when an account default is set; model `1..99` overrides;
 *  otherwise inherits provider default `1..99` when set. */
export function effectiveQuotaPauseBelowPercent(
  providerThreshold: number | undefined,
  modelThreshold: number | undefined
): EffectiveQuotaPauseThreshold {
  if (modelThreshold === 0) return { threshold: null, source: "off" };
  if (isValidProviderQuotaPausePercent(modelThreshold)) {
    return { threshold: modelThreshold, source: "model" };
  }
  if (isValidProviderQuotaPausePercent(providerThreshold)) {
    return { threshold: providerThreshold, source: "account" };
  }
  return { threshold: null, source: "none" };
}

export interface ModelCapabilitySettings {
  id: string;
  input: ModelInputType[];
  /** Whether this model is enabled in chat/routing/memory pickers. Absent or
   *  `true` means enabled; `false` disables it while keeping its saved settings. */
  enabled?: boolean;
  supportsReasoning?: boolean;
  /** Set on an `openai-compatible` chat model when not `"responses"`, or on a
   *  `cindy` chat model to override automatic protocol detection. */
  protocol?: ModelProtocol;
  /** A non-chat model: "decision" answers typed questions over OpenRouter's
   *  Decisions API ("openai-compatible" or "cindy" only); "embedding" produces
   *  vectors for Memory search ("openai", "openai-compatible", "google", or
   *  "cindy" only). Absent means a chat model. */
  kind?: ModelKind;
  /** What a call of this model costs; absent, Automatic (the price lists). */
  price?: ModelPriceSetting;
  /** Optional context window in tokens for a native chat model. When set,
   *  automatic compaction triggers at `min(global threshold, floor(window * 0.9))`.
   *  Absent uses the global compression threshold. */
  contextWindowTokens?: number;
  /** Optional per-model low-quota auto-pause override (quota-capable providers
   *  only): absent inherits the provider default, `0` disables auto-pause, and
   *  `1..99` pauses whenever any quota window drops below that percentage. */
  quotaPauseBelowPercent?: number;
}

/** True unless the model is explicitly disabled (`enabled === false`). */
export function isModelEnabled(model: { enabled?: boolean } | null | undefined): boolean {
  return model?.enabled !== false;
}

/** Computes the effective automatic compaction threshold, capping the global
 *  threshold at 90% of a model's context window when known. */
export function effectiveCompressionThresholdTokens(
  configuredThreshold: number,
  contextWindowTokens: number | null | undefined
): number {
  if (
    typeof contextWindowTokens !== "number" ||
    !Number.isFinite(contextWindowTokens) ||
    contextWindowTokens < SETTINGS_NUMBER_LIMITS.models.contextWindowTokens.min
  ) {
    return configuredThreshold;
  }
  const capped = Math.floor(contextWindowTokens * MODEL_CONTEXT_WINDOW_COMPACTION_RATIO);
  return Math.max(
    SETTINGS_NUMBER_LIMITS.agent.compressionThresholdTokens.min,
    Math.min(configuredThreshold, capped)
  );
}

export interface AgentModelSelection {
  model: string;
  reasoningEffort: ReasoningEffort;
  /** The service tier the step asks for; absent, none. */
  serviceTier?: ServiceTier;
}

type AgentModelSelectionUpdate = string | AgentModelSelection;

interface AgentModelOverrideSettings {
  manager: boolean;
  worker: boolean;
  personal: boolean;
  voiceAssistant: boolean;
  dream: boolean;
  /** The shared fast-tasks tier is set; unset, it inherits models.default. */
  fast: boolean;
}

interface DefaultModelSettings {
  model: string;
  reasoningEffort: ReasoningEffort;
  serviceTier?: ServiceTier;
  modelFallbacks: AgentModelSelection[];
}

interface CodexAuthSettings {
  /** `reauth`: the sign-in ended, or is the older Codex one; `noPlan`: it did
   *  not allow ChatGPT plan usage. */
  status: "missing" | "reauth" | "noPlan" | "authenticated";
  configured: boolean;
  accountId: string;
  email: string;
}

export type CindyAuthRealm = "cn" | "global";
export type CindyAccountKind = "personal" | "org";
export type CindyAuthState = "missing" | "reauth" | "authenticated";

export interface CindyAuthSettings {
  status: CindyAuthState;
  configured: boolean;
  realm?: CindyAuthRealm;
  kind?: CindyAccountKind;
  displayName?: string;
  email?: string;
  orgName?: string;
  accountTier?: string;
}

export interface ProviderSettings {
  /** User-facing display name; falls back to the provider key when absent. */
  name?: string;
  type: ProviderType;
  baseURL: string;
  /** Sanitized proxy setting for non-ACP providers: "" (system default),
   *  "direct", or proxy URL with any embedded userinfo stripped. */
  proxy?: string;
  /** True when the stored proxy URL includes embedded username/password auth. */
  proxyAuthConfigured?: boolean;
  /** How this connection charges, as Settings resolves it (see providerBilling). */
  billing: ProviderBilling;
  organizationId?: string;
  serviceTier?: string;
  models: ModelCapabilitySettings[];
  apiKeyConfigured: boolean;
  auth?: CodexAuthSettings;
  cindyAuth?: CindyAuthSettings;
  acp?: AcpProviderConfig;
  /** Default low-quota auto-pause threshold (1..99%) for quota-capable
   *  subscription providers (`agy`, `codex`, `grok`, `cindy`, `opencode-go`). Absent = off. */
  quotaPauseBelowPercent?: number;
}

interface ModelsSettings {
  default: DefaultModelSettings;
  providers: Record<string, ProviderSettings>;
  /** Explicit provider display order from SQLite; preserves order even for
   *  numeric legacy provider IDs (e.g. "1", "2") that JS objects sort numerically. */
  providerOrder?: string[];
  prices: { autoUpdate: boolean };
}

/** Iterates `providers` in explicit `providerOrder`, appending any remaining
 *  entries in object order. Avoids JS integer-key numeric sorting for legacy
 *  numeric provider IDs. */
export function orderedProviderEntries<T>(
  providers: Record<string, T>,
  providerOrder?: readonly string[]
): Array<[string, T]> {
  if (!providerOrder || providerOrder.length === 0) return Object.entries(providers);
  const seen = new Set<string>();
  const out: Array<[string, T]> = [];
  for (const id of providerOrder) {
    if (Object.hasOwn(providers, id) && !seen.has(id)) {
      seen.add(id);
      out.push([id, providers[id]!]);
    }
  }
  for (const [id, value] of Object.entries(providers)) {
    if (!seen.has(id)) out.push([id, value]);
  }
  return out;
}

export const PROVIDER_BILLING_VALUES = ["usage", "plan", "free"] as const satisfies readonly ProviderBilling[];

/** A connection's billing: what the user chose, else its type's default — a
 *  subscription plan (Codex, Cindy, OpenCode Go) or ACP CLI is a plan, every other type is paid per use. */
export function providerBilling(provider: { type: string; billing?: ProviderBilling }): ProviderBilling {
  return provider.billing ?? (
    provider.type === "codex"
    || provider.type === "cindy"
    || provider.type === "opencode-go"
    || provider.type === "acp"
      ? "plan"
      : "usage"
  );
}

const PRICE_KEY = /^(?:litellm:\S+|models\.dev:[^/\s]+\/\S+|openrouter:\S+)$/;
const RATE_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const;

/** A model's price setting, checked: a catalog model's key, or the user's own
 *  USD-per-1M rates (input and output required, cache rates optional). */
export function parseModelPriceSetting(value: unknown): { ok: true; value: ModelPriceSetting } | { ok: false } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false };
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, "as")) {
    const keys = Object.keys(record);
    return typeof record.as === "string" && PRICE_KEY.test(record.as) && keys.length === 1
      ? { ok: true, value: { as: record.as } }
      : { ok: false };
  }
  const rates: Record<string, number> = {};
  for (const key of RATE_KEYS) {
    // A null rate is no rate, as a null is no key anywhere in the file.
    if (!Object.hasOwn(record, key) || record[key] === undefined || record[key] === null) continue;
    const rate = record[key];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return { ok: false };
    rates[key] = rate;
  }
  if (rates.input === undefined || rates.output === undefined) return { ok: false };
  return { ok: true, value: rates as unknown as ModelPriceSetting };
}

interface AgentSettings {
  preferences: string;
  managerModel: AgentModelSelection;
  managerModelFallbacks: AgentModelSelection[];
  workerModel: AgentModelSelection;
  workerModelFallbacks: AgentModelSelection[];
  /** Personal agent's route; the default's while it has none of its own. */
  personalModel: AgentModelSelection;
  personalModelFallbacks: AgentModelSelection[];
  /** Voice assistant's route; the default's while it has none of its own. */
  voiceAssistantModel: AgentModelSelection;
  voiceAssistantModelFallbacks: AgentModelSelection[];
  /** The dream's route; the default's while it has none of its own. */
  dreamModel: AgentModelSelection;
  dreamModelFallbacks: AgentModelSelection[];
  /** Shared fast-tasks tier (memory extraction and page updates); the default's while it has none of its own. */
  fastModel?: AgentModelSelection;
  fastModelFallbacks?: AgentModelSelection[];
  /** Optional fast classifier tried first for quick judgements and screening.
   *  Unset, empty (never the default route). */
  decisionModel: AgentModelSelection;
  /** Optional fast non-ACP chat model (and fallbacks) used for quick-judgement
   *  fallback and second-look reviews. Unset, empty (never the default route). */
  judgementLlmModel: AgentModelSelection;
  judgementLlmModelFallbacks: AgentModelSelection[];
  /** When true (and no explicit judgementLlmModel is set), Judgement LLM
   *  follows Fast tasks (filtered to non-ACP chat models at Low effort). */
  judgementLlmFollowFast?: boolean;
  /** The tool-call review: off until the user turns it on; their rules for it. */
  toolReviewEnabled: boolean;
  toolReviewRules: string;
  modelOverrides: AgentModelOverrideSettings;
  compressionThresholdTokens: number;
  /** Idle compaction: on, how many minutes before the cache expires, and
   *  the smallest context it compacts. */
  idleCompactionEnabled: boolean;
  idleCompactionMinTokens: number;
  /** The personal agent's name; "" until named. */
  personalAgentName: string;
}

interface MemorySettingsConfig {
  embedding: {
    model: string;
  };
  dream: {
    enabled: boolean;
  };
}

export interface OpenAiVoiceProfileSettings {
  endpoint: VoiceEndpointMode;
  model: string;
  voice: string;
  baseURL: string;
  deployment: string;
  proxy?: string;
  proxyAuthConfigured?: boolean;
  delegationMode: VoiceDelegationMode;
  delegationModel: string;
  delegationReasoningEffort: ReasoningEffort;
  delegationWebSearch: boolean;
  apiKeyConfigured: boolean;
}

export interface QwenVoiceProfileSettings {
  region: VoiceQwenRegion;
  workspaceId: string;
  baseURL: string;
  model: string;
  voice: string;
  proxy?: string;
  proxyAuthConfigured?: boolean;
  delegationMode: VoiceDelegationMode;
  delegationModel: string;
  delegationWebSearch: boolean;
  apiKeyConfigured: boolean;
}

export interface VoiceProfilesSettings {
  openai: OpenAiVoiceProfileSettings;
  qwen: QwenVoiceProfileSettings;
}

interface VoiceSettingsConfig {
  provider: VoiceProviderType;
  providerName: string;
  providerType: VoiceProviderType;
  endpoint?: VoiceEndpointMode;
  region?: VoiceQwenRegion;
  workspaceId?: string;
  model: string;
  voice: string;
  language: string;
  baseURL: string;
  deployment: string;
  /** Sanitized proxy setting for live voice calls: "" (system default),
   *  "direct", or proxy URL with any embedded userinfo stripped. */
  proxy?: string;
  /** True when the stored voice proxy URL includes embedded username/password auth. */
  proxyAuthConfigured?: boolean;
  /** How live voice delegates reasoning and tool lookups: Mandate's own
   *  `Voice assistant` route (`client`) or server-side Responses (`responses`). */
  delegationMode?: VoiceDelegationMode;
  /** Responses model ID used when `delegationMode` is `"responses"`. */
  delegationModel?: string;
  /** Optional reasoning effort passed to Responses delegation (OpenAI/Azure). */
  delegationReasoningEffort?: ReasoningEffort;
  /** Whether to attach server-side built-in `web_search` in Responses delegation. */
  delegationWebSearch?: boolean;
  maxSessionMs: number;
  apiKeyConfigured: boolean;
  /** Per-provider saved voice profiles so switching between OpenAI Live and Qwen
   *  Live keeps each provider's API key, endpoint, model, voice, and delegation settings. */
  profiles?: VoiceProfilesSettings;
}

export type WebSearchFieldType = "model" | "provider" | "secret" | "url" | "choice";

/** One field of a search kind, as the Settings page draws it. A secret's
 *  value is never sent: `configured` says whether one is saved. */
export interface WebSearchFieldSettings {
  key: string;
  type: WebSearchFieldType;
  label: string;
  description?: string;
  required: boolean;
  value: string;
  configured?: boolean;
  options?: ReadonlyArray<{ value: string; label: string }>;
  placeholder?: string;
}

export interface WebSearchKindSettings {
  id: string;
  label: string;
  description: string;
  /** Every required field is filled, as saved. */
  setUp: boolean;
  fields: WebSearchFieldSettings[];
}

/** The kinds in the order "Search with" lists them; `use` is "off" or one of
 *  their ids. */
export interface WebSearchSettingsConfig {
  use: string;
  kinds: WebSearchKindSettings[];
}

/** One notification channel as the Settings page draws it: its values
 *  without the secrets, and which secrets are saved. */
export interface NotificationChannelSettings {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  includeText: boolean;
  values: Record<string, string>;
  secretsSaved: string[];
}

export interface NotificationsSettings {
  linkBase: string;
  desktopApp: boolean;
  channels: NotificationChannelSettings[];
}

/** A channel to save: without an id, a new one. A secret: a string sets it,
 *  "" keeps the saved one, null removes it; any other value likewise, but ""
 *  removes it too. */
export interface NotificationChannelPatch {
  id?: string;
  kind: string;
  name: string;
  enabled: boolean;
  includeText: boolean;
  values: Record<string, string | null>;
}

export interface SchedulesSettings {
  enabled: boolean;
}

export interface SkillsSettings {
  extraDirs: string[];
}

export interface SettingsConfigResponse {
  ok: true;
  restartRequired: boolean;
  server: {
    host: string;
    port: number;
  };
  models: ModelsSettings;
  agent: AgentSettings;
  memory: MemorySettingsConfig;
  voice: VoiceSettingsConfig;
  webSearch: WebSearchSettingsConfig;
  notifications: NotificationsSettings;
  /** The chat history limit, and the head a shortened tool output keeps
   *  (the file's alone). */
  retention: { chatMaxTableBytes: number; chatToolResultHeadChars: number };
  schedules?: SchedulesSettings;
  skills?: SkillsSettings;
}

export type SettingsConfigPayload = Omit<SettingsConfigResponse, "ok">;

export interface ProviderSettingsUpdate {
  name?: string;
  type: ProviderType;
  baseURL?: string | null;
  /** Proxy override for non-ACP providers: omitted/undefined keeps existing
   *  (including saved credentials), "" or null resets to system default,
   *  "direct" bypasses host proxy env vars, or an http(s)/socks5(h) URL. */
  proxy?: string | null;
  billing?: ProviderBilling | null;
  organizationId?: string | null;
  serviceTier?: ServiceTier | null;
  models?: ModelCapabilitySettings[] | null;
  apiKey?: string | null;
  clearApiKey?: boolean;
  acp?: Partial<AcpProviderConfig> | null;
  quotaPauseBelowPercent?: number | null;
}

export interface SettingsConfigUpdate {
  server?: {
    host?: string;
    port?: number;
  };
  models?: {
    default?: {
      model?: string | null;
      reasoningEffort?: ReasoningEffort | null;
      serviceTier?: ServiceTier | null;
      modelFallbacks?: AgentModelSelectionUpdate[] | null;
    };
    providers?: Record<string, ProviderSettingsUpdate>;
    /** A ChatGPT or Cindy sign-in's models, for its provider if it has none yet;
     *  the first becomes the default model when none is set. */
    planModels?: {
      provider: string;
      models: Array<string | Pick<ModelCapabilitySettings, "id" | "input" | "supportsReasoning">>;
    };
    prices?: { autoUpdate?: boolean };
  };
  agent?: {
    preferences?: string | null;
    managerModel?: AgentModelSelectionUpdate | null;
    managerModelFallbacks?: AgentModelSelectionUpdate[] | null;
    workerModel?: AgentModelSelectionUpdate | null;
    workerModelFallbacks?: AgentModelSelectionUpdate[] | null;
    personalModel?: AgentModelSelectionUpdate | null;
    personalModelFallbacks?: AgentModelSelectionUpdate[] | null;
    voiceAssistantModel?: AgentModelSelectionUpdate | null;
    voiceAssistantModelFallbacks?: AgentModelSelectionUpdate[] | null;
    dreamModel?: AgentModelSelectionUpdate | null;
    dreamModelFallbacks?: AgentModelSelectionUpdate[] | null;
    fastModel?: AgentModelSelectionUpdate | null;
    fastModelFallbacks?: AgentModelSelectionUpdate[] | null;
    decisionModel?: AgentModelSelectionUpdate | null;
    judgementLlmModel?: AgentModelSelectionUpdate | null;
    judgementLlmModelFallbacks?: AgentModelSelectionUpdate[] | null;
    judgementLlmFollowFast?: boolean | null;
    toolReviewEnabled?: boolean | null;
    toolReviewRules?: string | null;
    compressionThresholdTokens?: number | null;
    idleCompactionEnabled?: boolean | null;
    idleCompactionMinTokens?: number | null;
    personalAgentName?: string | null;
  };
  memory?: {
    embedding?: {
      model?: string | null;
    };
    dream?: {
      enabled?: boolean | null;
    };
  };
  voice?: {
    provider?: VoiceProviderType | string | null;
    endpoint?: VoiceEndpointMode | null;
    region?: VoiceQwenRegion | null;
    workspaceId?: string | null;
    model?: string | null;
    voice?: string | null;
    language?: string | null;
    baseURL?: string | null;
    deployment?: string | null;
    /** Proxy override for live voice calls: omitted/undefined keeps existing
     *  (including saved credentials), "" or null resets to system default,
     *  "direct" bypasses host proxy env vars, or an http(s)/socks5(h) URL. */
    proxy?: string | null;
    delegationMode?: VoiceDelegationMode | null;
    delegationModel?: string | null;
    delegationReasoningEffort?: ReasoningEffort | null;
    delegationWebSearch?: boolean | null;
    maxSessionMs?: number | null;
    apiKey?: string | null;
    clearApiKey?: boolean;
    profiles?: {
      openai?: {
        endpoint?: VoiceEndpointMode | null;
        model?: string | null;
        voice?: string | null;
        baseURL?: string | null;
        deployment?: string | null;
        proxy?: string | null;
        delegationMode?: VoiceDelegationMode | null;
        delegationModel?: string | null;
        delegationReasoningEffort?: ReasoningEffort | null;
        delegationWebSearch?: boolean | null;
        apiKey?: string | null;
        clearApiKey?: boolean;
      };
      qwen?: {
        region?: VoiceQwenRegion | null;
        workspaceId?: string | null;
        baseURL?: string | null;
        model?: string | null;
        voice?: string | null;
        proxy?: string | null;
        delegationMode?: VoiceDelegationMode | null;
        delegationModel?: string | null;
        delegationWebSearch?: boolean | null;
        apiKey?: string | null;
        clearApiKey?: boolean;
      };
    };
  };
  /** A kind's values by field: a string sets one (a blank secret keeps the
   *  saved key), null removes it. Kinds left out are kept. */
  webSearch?: {
    use?: string | null;
    kinds?: Record<string, Record<string, string | null>>;
  };
  retention?: { chatMaxTableBytes?: number | null };
  notifications?: {
    /** Blank or null clears it; otherwise an http(s) address. */
    linkBase?: string | null;
    desktopApp?: boolean;
    upsert?: NotificationChannelPatch[];
    /** Channel ids. */
    remove?: string[];
  };
  schedules?: {
    enabled?: boolean | null;
  };
  skills?: {
    extraDirs?: string[] | null;
  };
}
