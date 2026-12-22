import {
  ACP_AGY_DEFAULT_APP_DATA_DIR,
  ACP_CODEX_CLIENT_NAME_MAX,
  ACP_CODEX_DEFAULT_CLIENT_NAME,
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  ACP_PRESET_VALUES,
  ACP_RESERVED_ENV_KEYS,
  DEFAULT_MODEL_INPUTS,
  MODEL_INPUT_TYPE_VALUES,
  PROVIDER_BASE_URL_DEFAULTS,
  PROVIDER_TYPE_VALUES,
  REASONING_EFFORT_VALUES,
  SERVICE_TIER_VALUES,
  PROVIDER_SERVICE_TIER_VALUES,
  VOICE_PROVIDER_TYPE_VALUES,
  defaultAcpConfigForPreset,
  isValidAcpAppDataDir,
  isValidAcpEnvKey,
  isValidAcpEnvValue,
  isValidCodexClientName,
  isValidCodexIdentifier,
  reconcileAgyAppDataDirArgs,
  type AcpPreset,
  type AcpProviderConfig,
  type ModelInputType,
  type ReasoningEffort,
  type ServiceTier
} from "../../shared/settings.js";

export type JsonObject = Record<string, unknown>;


export const PROVIDER_TYPES: ReadonlySet<string> = new Set(PROVIDER_TYPE_VALUES);
export const VOICE_PROVIDER_TYPES: ReadonlySet<string> = new Set(VOICE_PROVIDER_TYPE_VALUES);
export const REASONING_EFFORTS: ReadonlySet<string> = new Set(REASONING_EFFORT_VALUES);
export const MODEL_INPUT_TYPES = new Set<ModelInputType>(MODEL_INPUT_TYPE_VALUES);
export const SERVICE_TIERS: ReadonlySet<string> = new Set(SERVICE_TIER_VALUES);
export const PROVIDER_DEFAULTS: Record<string, { baseURL: string }> = PROVIDER_BASE_URL_DEFAULTS;

export function normalizeModelInputs(value: unknown): ModelInputType[] {
  if (value === undefined || value === null) return [...DEFAULT_MODEL_INPUTS];
  const inputs = new Set<ModelInputType>(["text"]);
  if (!Array.isArray(value)) throw new Error("models[].input must be an array");
  if (value.length === 0) {
    throw new Error('models[].input cannot be empty; omit `input` for default ["text", "image"] or pass ["text"] for text-only');
  }
  for (const item of value) {
    if (typeof item !== "string") throw new Error("models[].input entries must be strings");
    const normalized = item.trim().toLowerCase();
    if (!MODEL_INPUT_TYPES.has(normalized as ModelInputType)) {
      throw new Error(`unsupported model input: ${item}`);
    }
    inputs.add(normalized as ModelInputType);
  }
  return [...inputs];
}

export function normalizeProviderType(value: unknown): string {
  if (typeof value !== "string") return "";
  const type = value.trim().toLowerCase();
  if (type === "openai-compatible") return "custom";
  return PROVIDER_TYPES.has(type) ? type : "";
}

export function normalizeProviderName(value: unknown) {
  if (typeof value !== "string") return "";
  const name = value.trim();
  return isValidProviderName(name) ? name : "";
}

export function isValidProviderName(name: string) {
  return /^[A-Za-z0-9._-]+$/.test(name);
}

export function normalizeServiceTier(value: unknown): ServiceTier {
  const tier = normalizeOptionalString(value).toLowerCase();
  return SERVICE_TIERS.has(tier) ? tier as ServiceTier : "";
}

const PROVIDER_SERVICE_TIERS: ReadonlySet<string> = new Set(PROVIDER_SERVICE_TIER_VALUES);

/** A provider-wide tier: one a step alone can ask for is none. */
export function normalizeProviderServiceTier(value: unknown): ServiceTier {
  const tier = normalizeServiceTier(value);
  return PROVIDER_SERVICE_TIERS.has(tier) ? tier : "";
}

export function normalizeReasoningEffort(
  value: unknown,
  fallback: ReasoningEffort = "provider-default"
): ReasoningEffort {
  if (typeof value !== "string") return fallback;
  const effort = value.trim().toLowerCase();
  return REASONING_EFFORTS.has(effort) ? effort as ReasoningEffort : fallback;
}

export function normalizeOptionalString(value: unknown) {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim();
}

export function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

const ACP_PRESETS: ReadonlySet<string> = new Set(ACP_PRESET_VALUES);

export { isValidAcpAppDataDir };

/** Validates an incoming `acp.env` patch object and throws a clear error for invalid or reserved keys. */
export function assertValidAcpEnvPatch(value: unknown): void {
  if (value === undefined || value === null) return;
  if (!isJsonObject(value)) {
    throw new Error("acp.env must be an object of string values");
  }
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = rawKey.trim();
    if (typeof rawValue !== "string" || !isValidAcpEnvValue(rawValue)) {
      throw new Error(`Invalid value for ACP environment variable ${key || rawKey}`);
    }
    if (!isValidAcpEnvKey(key)) {
      const reserved = ACP_RESERVED_ENV_KEYS.includes(
        key.toUpperCase() as (typeof ACP_RESERVED_ENV_KEYS)[number]
      );
      throw new Error(
        reserved
          ? `${key} cannot be overridden in ACP environment settings.`
          : `Invalid ACP environment variable name: ${key || rawKey}`
      );
    }
  }
}

export function assertValidCodexClientNamePatch(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") {
    throw new Error("Codex clientName must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed && !isValidCodexClientName(trimmed)) {
    throw new Error(`Codex clientName must be 1-${ACP_CODEX_CLIENT_NAME_MAX} non-whitespace printable characters.`);
  }
}

export function normalizeAcpProviderConfig(value: unknown): AcpProviderConfig {
  const raw = isJsonObject(value) ? value : {};
  const rawPreset = typeof raw.preset === "string" ? raw.preset.trim().toLowerCase() : "";
  const preset: AcpPreset = ACP_PRESETS.has(rawPreset) ? (rawPreset as AcpPreset) : "custom";
  const defaults = defaultAcpConfigForPreset(preset);

  const rawAppDataDir = typeof raw.appDataDir === "string" ? raw.appDataDir.trim() : "";
  const appDataDir = preset === "agy"
    ? (isValidAcpAppDataDir(rawAppDataDir) ? rawAppDataDir : ACP_AGY_DEFAULT_APP_DATA_DIR)
    : undefined;

  const rawModelProvider = typeof raw.modelProvider === "string" ? raw.modelProvider.trim() : "";
  const modelProvider = preset === "codex"
    ? (isValidCodexIdentifier(rawModelProvider) ? rawModelProvider : ACP_CODEX_DEFAULT_MODEL_PROVIDER)
    : undefined;

  const rawClientName = typeof raw.clientName === "string" ? raw.clientName.trim() : "";
  const clientName = preset === "codex" && rawClientName && rawClientName !== ACP_CODEX_DEFAULT_CLIENT_NAME && isValidCodexClientName(rawClientName)
    ? rawClientName
    : undefined;

  const command = typeof raw.command === "string" && raw.command.trim()
    ? raw.command.trim()
    : defaults.command;

  let args: string[];
  if (Array.isArray(raw.args)) {
    args = raw.args.filter((item): item is string => typeof item === "string");
  } else if (preset === "agy" && appDataDir) {
    args = [
      "acp",
      "--stdio",
      "--app-data-dir",
      appDataDir,
      "--include-default-customizations=false",
      "--disable-telemetry"
    ];
  } else {
    args = [...defaults.args];
  }
  if (preset === "agy" && appDataDir) {
    args = reconcileAgyAppDataDirArgs(args, appDataDir);
  }

  const envEntries: Array<[string, string]> = [];
  if (isJsonObject(raw.env)) {
    for (const [rawKey, rawValue] of Object.entries(raw.env)) {
      const key = rawKey.trim();
      if (typeof rawValue !== "string" || !isValidAcpEnvKey(key) || !isValidAcpEnvValue(rawValue)) continue;
      envEntries.push([key, rawValue]);
    }
    envEntries.sort(([a], [b]) => a.localeCompare(b));
  }
  const env = envEntries.length > 0 ? Object.fromEntries(envEntries) : undefined;

  return {
    preset,
    command,
    args,
    ...(appDataDir ? { appDataDir } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(clientName ? { clientName } : {}),
    ...(env ? { env } : {})
  };
}
