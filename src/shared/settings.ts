type SettingOption<T extends string = string> = {
  value: T;
  label: string;
};

import type { ModelPriceSetting, ProviderBilling } from "./api/pricing.js";

export const PROVIDER_TYPE_VALUES = [
  "openai",
  "openai-compatible",
  "kilo",
  "codex",
  "anthropic",
  "google",
  "acp"
] as const;
export type ProviderType = (typeof PROVIDER_TYPE_VALUES)[number];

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
  /** Optional non-sensitive environment variables merged into the spawned CLI process. */
  env?: Record<string, string>;
}

/** Safe Codex `model_provider` identifier (no whitespace, slashes, TOML syntax, or leading dash). */
export function isValidCodexIdentifier(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  return /^[A-Za-z0-9._-]+$/.test(trimmed);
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
      args: ["exec", "--output-format", "acp"]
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

export const VOICE_PROVIDER_TYPE_VALUES = ["openai"] as const;
export type VoiceProviderType = (typeof VOICE_PROVIDER_TYPE_VALUES)[number];

export const LOG_LEVEL_VALUES = ["silent", "error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVEL_VALUES)[number];

/** The service tiers a model call can ask for; "" asks for none. */
export const SERVICE_TIER_VALUES = ["", "priority", "flex", "ultrafast"] as const;
export type ServiceTier = (typeof SERVICE_TIER_VALUES)[number];
/** The tiers a provider can set for all its steps: Ultrafast is a step's own,
 *  as only some models and plans take it. */
export const PROVIDER_SERVICE_TIER_VALUES = ["", "priority", "flex"] as const;

/** Why the tool-call review cannot be turned on: it holds calls back only on
 *  a second look, which has no model. The server's refusal and Settings say it. */
export const TOOL_REVIEW_UNAVAILABLE = "Set a model for the tool-call review's second look in Routing first.";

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
/** The API Mandate speaks to a custom (OpenAI-compatible) provider's model.
 *  Absent means "responses"; every other provider type has one fixed API. */
export const MODEL_PROTOCOL_VALUES = ["responses", "chat", "messages"] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOL_VALUES)[number];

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
  return providerType === "openai-compatible" && protocol !== "messages";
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

export const DEFAULT_VOICE_CONTEXT_MESSAGE_COUNT = 25;
export const DEFAULT_COMPRESSION_THRESHOLD_TOKENS = 500000;
/** Idle compaction runs this many minutes before a thread's cache expires. */
export const DEFAULT_IDLE_COMPACTION_LEAD_MINUTES = 5;
/** Idle compaction leaves threads smaller than this as they are. */
export const DEFAULT_IDLE_COMPACTION_MIN_TOKENS = 200000;

export const PROVIDER_BASE_URL_DEFAULTS: Record<ProviderType, { baseURL: string }> = {
  openai: { baseURL: "https://api.openai.com/v1" },
  "openai-compatible": { baseURL: "" },
  kilo: { baseURL: "https://api.kilo.ai/api/gateway" },
  codex: { baseURL: "https://api.openai.com/v1" },
  anthropic: { baseURL: "https://api.anthropic.com/v1" },
  google: { baseURL: "https://generativelanguage.googleapis.com/v1beta" },
  acp: { baseURL: "" }
};

export const PROVIDER_DEFAULT_MODEL_IDS: Record<ProviderType, string> = {
  openai: "gpt-4.1-mini",
  "openai-compatible": "",
  kilo: "kilo-auto/balanced",
  // A ChatGPT plan's models are the ones its sign-in lists.
  codex: "",
  anthropic: "claude-haiku-4-5",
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
    idleCompactionLeadMinutes: { min: 1, max: 59 },
    idleCompactionMinTokens: { min: 1000 }
  },
  models: {
    cacheLifetimeMinutes: { min: 0, max: 1440 }
  },
  voice: {
    idleTimeoutMs: { min: 0 },
    maxSessionMs: { min: 0 },
    contextMessageCount: { min: 0, max: 100 }
  },
  retention: {
    // Under a megabyte every real database is over it for good, which turns
    // the age-gated pass into "shorten everything".
    chatMaxTableBytes: { min: 1024 * 1024 }
  }
} as const;

/** The chat history limit when the config file names none. */
export const DEFAULT_CHAT_MAX_TABLE_BYTES = 1024 * 1024 * 1024;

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
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" }
];

export const VOICE_ENDPOINT_VALUES = ["openai", "azure", "custom"] as const;
export type VoiceEndpointMode = (typeof VOICE_ENDPOINT_VALUES)[number];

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

export interface ModelCapabilitySettings {
  id: string;
  input: ModelInputType[];
  supportsReasoning?: boolean;
  /** Set only on a custom provider's model, and only when not "responses". */
  protocol?: Exclude<ModelProtocol, "responses">;
  /** A decision model: it answers typed questions over OpenRouter's Decisions
   *  API instead of chatting. Set only on a custom provider's model; absent,
   *  a chat model. */
  kind?: "decision";
  /** What a call of this model costs; absent, Automatic (the price lists). */
  price?: ModelPriceSetting;
  /** How many minutes its provider keeps a cached prompt after its last use,
   *  for idle compaction; 0 is off. Absent, the family's default (Claude 60,
   *  GPT 30, any other off). */
  cacheLifetimeMinutes?: number;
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
  extraction: boolean;
  /** The subagent route is set; unset, a subagent runs on the route of the agent that asks. */
  subagent: boolean;
  /** The page updates' route is set; unset, a page subagent runs as subagents do. */
  page: boolean;
  /** The skill review's route is set; unset, a review runs on the Dream's. */
  skillReview: boolean;
  /** Manager request check's own route is set; unset, it runs on Decisions while that is on. */
  managerRequestCheck: boolean;
  /** Manager stop check's own route is set; unset, it runs on Decisions while that is on. */
  managerStopCheck: boolean;
  /** Memory repeat check's own route is set; unset, it runs on Decisions while that is on. */
  memoryRepeatCheck: boolean;
  /** The tool-call review's screen has its own route; unset, it runs on Decisions while that is on. */
  toolReviewScreen: boolean;
  /** The second look has its own route; unset, it runs on Decisions' chat models while that is on. */
  toolReviewSecondLook: boolean;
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
  acp?: AcpProviderConfig;
}

interface ModelsSettings {
  default: DefaultModelSettings;
  providers: Record<string, ProviderSettings>;
  prices: { autoUpdate: boolean };
}

export const PROVIDER_BILLING_VALUES = ["usage", "plan", "free"] as const satisfies readonly ProviderBilling[];

/** A connection's billing: what the user chose, else its type's default — a
 *  ChatGPT sign-in (Codex) or ACP CLI is a plan, every other type is paid per use. */
export function providerBilling(provider: { type: string; billing?: ProviderBilling }): ProviderBilling {
  return provider.billing ?? (provider.type === "codex" || provider.type === "acp" ? "plan" : "usage");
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
  /** Memory extraction's route; the default's while it has none of its own. */
  extractionModel: AgentModelSelection;
  extractionModelFallbacks: AgentModelSelection[];
  /** The subagents' route; the default's chain while the file sets
   *  none (`modelOverrides.subagent` false), when a subagent runs on the route
   *  of the agent that asks instead. */
  subagentModel: AgentModelSelection;
  subagentModelFallbacks: AgentModelSelection[];
  /** The page updates' route (Personal agent's page subagents); the default's
   *  chain while the file sets none, when they run as subagents do. */
  pageModel: AgentModelSelection;
  pageModelFallbacks: AgentModelSelection[];
  /** The skill review's route; the Dream's chain while the file sets none. */
  skillReviewModel: AgentModelSelection;
  skillReviewModelFallbacks: AgentModelSelection[];
  /** Decisions: the models Mandate asks for quick judgements; its chain is
   *  kept while it is switched off. Unset, empty (never the default's). */
  decisionsEnabled: boolean;
  decisionsModel: AgentModelSelection;
  decisionsModelFallbacks: AgentModelSelection[];
  /** Manager request check's own route; unset, empty (it runs on Decisions). */
  managerRequestCheckModel: AgentModelSelection;
  managerRequestCheckModelFallbacks: AgentModelSelection[];
  /** Whether manager request check runs at all; on unless switched off. */
  managerRequestCheckEnabled: boolean;
  /** Manager stop check's own route; unset, empty (it runs on Decisions). */
  managerStopCheckModel: AgentModelSelection;
  managerStopCheckModelFallbacks: AgentModelSelection[];
  /** Whether manager stop check runs at all; off until switched on. */
  managerStopCheckEnabled: boolean;
  /** Memory repeat check's own route; unset, empty (it runs on Decisions). */
  memoryRepeatCheckModel: AgentModelSelection;
  memoryRepeatCheckModelFallbacks: AgentModelSelection[];
  /** Whether memory repeat check runs at all; off until switched on. */
  memoryRepeatCheckEnabled: boolean;
  /** The tool-call review: off until the user turns it on; their rules for it. */
  toolReviewEnabled: boolean;
  toolReviewRules: string;
  /** Its two stages' own routes; unset, empty (they run on Decisions). */
  toolReviewScreenModel: AgentModelSelection;
  toolReviewScreenModelFallbacks: AgentModelSelection[];
  toolReviewSecondLookModel: AgentModelSelection;
  toolReviewSecondLookModelFallbacks: AgentModelSelection[];
  modelOverrides: AgentModelOverrideSettings;
  compressionThresholdTokens: number;
  /** Idle compaction: on, how many minutes before the cache expires, and
   *  the smallest context it compacts. */
  idleCompactionEnabled: boolean;
  idleCompactionLeadMinutes: number;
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

interface VoiceSettingsConfig {
  provider: string;
  providerName: string;
  providerType: VoiceProviderType;
  endpoint?: VoiceEndpointMode;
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
  idleTimeoutMs: number;
  maxSessionMs: number;
  contextMessageCount: number;
  apiKeyConfigured: boolean;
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

export interface LoggingSettings {
  level: LogLevel;
  streamTrace: boolean;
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
  logging?: LoggingSettings;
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
    /** A ChatGPT sign-in's models, for its provider if it has none yet; the
     *  first becomes the default model when none is set. */
    planModels?: { provider: string; models: string[] };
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
    extractionModel?: AgentModelSelectionUpdate | null;
    extractionModelFallbacks?: AgentModelSelectionUpdate[] | null;
    subagentModel?: AgentModelSelectionUpdate | null;
    subagentModelFallbacks?: AgentModelSelectionUpdate[] | null;
    pageModel?: AgentModelSelectionUpdate | null;
    pageModelFallbacks?: AgentModelSelectionUpdate[] | null;
    skillReviewModel?: AgentModelSelectionUpdate | null;
    skillReviewModelFallbacks?: AgentModelSelectionUpdate[] | null;
    decisionsEnabled?: boolean | null;
    decisionsModel?: AgentModelSelectionUpdate | null;
    decisionsModelFallbacks?: AgentModelSelectionUpdate[] | null;
    managerRequestCheckModel?: AgentModelSelectionUpdate | null;
    managerRequestCheckModelFallbacks?: AgentModelSelectionUpdate[] | null;
    managerRequestCheckEnabled?: boolean | null;
    managerStopCheckModel?: AgentModelSelectionUpdate | null;
    managerStopCheckModelFallbacks?: AgentModelSelectionUpdate[] | null;
    managerStopCheckEnabled?: boolean | null;
    memoryRepeatCheckModel?: AgentModelSelectionUpdate | null;
    memoryRepeatCheckModelFallbacks?: AgentModelSelectionUpdate[] | null;
    memoryRepeatCheckEnabled?: boolean | null;
    toolReviewEnabled?: boolean | null;
    toolReviewRules?: string | null;
    toolReviewScreenModel?: AgentModelSelectionUpdate | null;
    toolReviewScreenModelFallbacks?: AgentModelSelectionUpdate[] | null;
    toolReviewSecondLookModel?: AgentModelSelectionUpdate | null;
    toolReviewSecondLookModelFallbacks?: AgentModelSelectionUpdate[] | null;
    compressionThresholdTokens?: number | null;
    idleCompactionEnabled?: boolean | null;
    idleCompactionLeadMinutes?: number | null;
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
    provider?: string | null;
    endpoint?: VoiceEndpointMode | null;
    model?: string | null;
    voice?: string | null;
    language?: string | null;
    baseURL?: string | null;
    deployment?: string | null;
    /** Proxy override for live voice calls: omitted/undefined keeps existing
     *  (including saved credentials), "" or null resets to system default,
     *  "direct" bypasses host proxy env vars, or an http(s)/socks5(h) URL. */
    proxy?: string | null;
    idleTimeoutMs?: number | null;
    maxSessionMs?: number | null;
    contextMessageCount?: number | null;
    apiKey?: string | null;
    clearApiKey?: boolean;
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
  logging?: {
    level?: LogLevel | null;
    streamTrace?: boolean | null;
  };
  schedules?: {
    enabled?: boolean | null;
  };
  skills?: {
    extraDirs?: string[] | null;
  };
}
