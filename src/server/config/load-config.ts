import { resolveDataDir } from "../platform/fs/data-dir.js";
import { normalizeOptionalString } from "./normalizers.js";
import { CONFIG_NOT_AN_OBJECT, configPath, createConfigStore } from "./config-store.js";
import { ConfigFileError, configFileProblems } from "./file-check.js";
import { flatFromFile } from "./file-layout.js";
import { DEFAULT_CONFIG } from "./defaults.js";
import { isObject, mergeConfig, withoutNulls } from "./json.js";
import type { Config, JsonObject as ConfigJsonObject, MemoryConfig } from "./types.js";
import { normalizeLogLevel } from "../platform/logger.js";
import { startOverrides } from "./start-overrides.js";
import {
  normalizeAgentModelConfig,
  normalizeModelsConfig,
  normalizeVoiceConfig
} from "./model-resolution.js";
import type { JsonStore } from "../platform/storage/json-store.js";
import { normalizeRuntimeConfig } from "./runtime-config.js";
import { normalizePersonalAgentName } from "../../shared/personal-agent-name.js";
export type {
  AgentRoute,
  NotificationChannelConfig,
  Config,
  JsonObject,
  ProviderConfig,
  ResolvedProviderConfig
} from "./types.js";
export { modelSupportsInput, providerDisplayName } from "./model-resolution.js";

export interface LoadConfigOptions {
  /** Flat application-settings overlay read from SQLite (`ProviderStore` +
   *  `AppSettingsStore`). Any section present here replaces the corresponding
   *  section from `config.json` before defaults are applied. */
  dbOverlay?: ConfigJsonObject;
  /** When true, `dbOverlay.models.providers` (even if empty) is authoritative
   *  and replaces any `models.providers` entries from `config.json`. */
  dbProvidersAuthoritative?: boolean;
}

const DB_APP_SECTIONS = [
  "agent",
  "memory",
  "voice",
  "webSearch",
  "notifications",
  "retention",
  "logging",
  "schedules",
  "skills"
] as const;

export function loadConfig(
  dir = resolveDataDir(),
  configStore: JsonStore<ConfigJsonObject> = createConfigStore(dir),
  options?: LoadConfigOptions
): Config {
  const file = configPath(dir);
  // The loader merges the app's flat keys (file-layout.ts).
  const fileConfig = flatFromFile(withoutNulls(readChecked(configStore, file)));
  const effectiveConfig: ConfigJsonObject = { ...fileConfig };
  const dbClean = options?.dbOverlay ? withoutNulls(options.dbOverlay) : null;
  if (dbClean) {
    if (isObject(dbClean.models)) {
      const fileModels = isObject(effectiveConfig.models) ? { ...effectiveConfig.models } : {};
      if (Object.hasOwn(dbClean.models, "default")) fileModels.default = dbClean.models.default;
      if (Object.hasOwn(dbClean.models, "prices")) fileModels.prices = dbClean.models.prices;
      if (options?.dbProvidersAuthoritative || Object.hasOwn(dbClean.models, "providers")) {
        fileModels.providers = isObject(dbClean.models.providers) ? dbClean.models.providers : {};
      }
      effectiveConfig.models = fileModels;
    } else if (options?.dbProvidersAuthoritative) {
      const fileModels = isObject(effectiveConfig.models) ? { ...effectiveConfig.models } : {};
      fileModels.providers = {};
      effectiveConfig.models = fileModels;
    }
    for (const section of DB_APP_SECTIONS) {
      if (Object.hasOwn(dbClean, section)) effectiveConfig[section] = dbClean[section];
    }
  }
  const fileAgent = isObject(effectiveConfig.agent) ? effectiveConfig.agent : {};
  const merged = mergeConfig(DEFAULT_CONFIG, effectiveConfig);

  merged.host = merged.host.trim();
  const flags = startOverrides();
  if (flags.host) merged.host = flags.host;
  if (flags.port !== undefined) merged.port = flags.port;
  merged.logging = isObject(merged.logging)
    ? { ...(merged.logging as Config["logging"]) }
    : { ...DEFAULT_CONFIG.logging };
  merged.logging.level = flags.logLevel ?? normalizeLogLevel(merged.logging.level, DEFAULT_CONFIG.logging.level);
  merged.logging.stacks = merged.logging.stacks === true;
  merged.logging.streamTrace = merged.logging.streamTrace !== false;
  // Only `false` turns schedules off. SQLite overlay in `effectiveConfig`
  // takes precedence over legacy config.json entries.
  merged.schedules = { enabled: !(isObject(effectiveConfig.schedules) && effectiveConfig.schedules.enabled === false) };
  const extraDirs = isObject(effectiveConfig.skills) && Array.isArray(effectiveConfig.skills.extraDirs)
    ? effectiveConfig.skills.extraDirs
    : [];
  merged.skills = { extraDirs: extraDirs.filter((dir): dir is string => typeof dir === "string").map((dir) => dir.trim()).filter(Boolean) };

  normalizeModelsConfig(merged);

  // A start override the CLI did not check (a test's): the default.
  if (!Number.isFinite(merged.port)) {
    merged.port = DEFAULT_CONFIG.port;
  }
  merged.runtime = normalizeRuntimeConfig(fileConfig.runtime);

  normalizeAgentModelConfig(merged, fileAgent);
  merged.agent.preferences = normalizeOptionalString(merged.agent.preferences);
  merged.agent.toolReviewRules = normalizeOptionalString(merged.agent.toolReviewRules);

  // One line (the check has kept it within the limit).
  merged.agent.personalAgentName = normalizePersonalAgentName(merged.agent.personalAgentName) ?? "";

  normalizeMemoryConfig(merged.memory);

  merged.webSearch = normalizeWebSearchConfig(merged.webSearch);
  merged.notifications = normalizeNotificationsConfig(merged.notifications);
  normalizeVoiceConfig(merged);

  return merged;
}

/** The file's contents, refused with its problems when the server cannot
 *  use them as written. */
function readChecked(configStore: JsonStore<ConfigJsonObject>, file: string): ConfigJsonObject {
  let raw: ConfigJsonObject;
  try {
    raw = configStore.read();
  } catch (error) {
    if (error instanceof SyntaxError) throw ConfigFileError.syntax(file, error.message);
    if (error instanceof Error && error.message === CONFIG_NOT_AN_OBJECT) throw ConfigFileError.notAnObject(file);
    throw error;
  }
  const problems = configFileProblems(raw);
  if (problems.length > 0) throw ConfigFileError.invalid(file, problems);
  return raw;
}

function normalizeMemoryConfig(memory: MemoryConfig) {
  memory.embedding.model = normalizeOptionalString(memory.embedding.model);
  if (typeof memory.dream.enabled !== "boolean") {
    memory.dream.enabled = DEFAULT_CONFIG.memory.dream.enabled;
  }
}

/** As the file has it, kept to the shape: a channel needs an id and a kind;
 *  values that are not strings go. */
function normalizeNotificationsConfig(value: unknown): Config["notifications"] {
  const section = isObject(value) ? value : {};
  const defaults = DEFAULT_CONFIG.notifications;
  const text = (v: unknown, fallback: string) => (typeof v === "string" ? v.trim() : fallback);
  const channels: Config["notifications"]["channels"] = [];
  for (const raw of Array.isArray(section.channels) ? section.channels : []) {
    if (!isObject(raw)) continue;
    const id = text(raw.id, "");
    const kind = text(raw.kind, "");
    if (!id || !kind) continue;
    const values = isObject(raw.values)
      ? Object.fromEntries(Object.entries(raw.values).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : {};
    channels.push({ id, kind, name: text(raw.name, "") || kind, enabled: raw.enabled !== false, includeText: raw.includeText !== false, values });
  }
  return {
    linkBase: text(section.linkBase, defaults.linkBase),
    desktopApp: section.desktopApp === true,
    telegramApiBase: text(section.telegramApiBase, "") || defaults.telegramApiBase,
    channels
  };
}

/** The choice as a trimmed string ("off" when it is not one); each kind's
 *  values that are strings, kinds that are objects. */
function normalizeWebSearchConfig(value: unknown): Config["webSearch"] {
  const section = isObject(value) ? value : {};
  const use = typeof section.use === "string" && section.use.trim() ? section.use.trim() : "off";
  const kinds: Config["webSearch"]["kinds"] = {};
  if (isObject(section.kinds)) {
    for (const [id, values] of Object.entries(section.kinds)) {
      if (!isObject(values)) continue;
      kinds[id] = Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    }
  }
  return { use, kinds };
}
