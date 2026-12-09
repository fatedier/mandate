import {
  PROVIDER_TYPES,
  REASONING_EFFORTS,
  assertValidAcpEnvPatch,
  isJsonObject,
  isValidProviderName,
  normalizeAcpProviderConfig,
  type JsonObject
} from "../../config/normalizers.js";
import {
  LOG_LEVEL_VALUES,
  PROVIDER_BILLING_VALUES,
  SETTINGS_NUMBER_LIMITS,
  VOICE_ENDPOINT_VALUES,
  isValidProviderProxy,
  normalizeProviderDisplayName,
  normalizeProviderProxy
} from "../../../shared/settings.js";
import { PERSONAL_AGENT_NAME_MAX, normalizePersonalAgentName } from "../../../shared/personal-agent-name.js";
import {
  normalizeHost,
  normalizePort,
  sectionFor,
  setAgentModelSelection,
  setAgentModelSelectionArray,
  setCodexServiceTier,
  setServiceTier,
  setBoolean,
  setEnum,
  setModelRef,
  setPositiveNumber,
  setWholeNumber,
  setProviderModels,
  setSecret,
  setString
} from "./config-patch-helpers.js";

const AGENT_KEYS = [
  "preferences",
  "managerModel",
  "managerModelFallbacks",
  "workerModel",
  "workerModelFallbacks",
  "personalModel",
  "personalModelFallbacks",
  "voiceAssistantModel",
  "voiceAssistantModelFallbacks",
  "dreamModel",
  "dreamModelFallbacks",
  "extractionModel",
  "extractionModelFallbacks",
  "subagentModel",
  "subagentModelFallbacks",
  "pageModel",
  "pageModelFallbacks",
  "skillReviewModel",
  "skillReviewModelFallbacks",
  "decisionsEnabled",
  "decisionsModel",
  "decisionsModelFallbacks",
  "managerRequestCheckModel",
  "managerRequestCheckModelFallbacks",
  "managerRequestCheckEnabled",
  "managerStopCheckModel",
  "managerStopCheckModelFallbacks",
  "managerStopCheckEnabled",
  "memoryRepeatCheckModel",
  "memoryRepeatCheckModelFallbacks",
  "memoryRepeatCheckEnabled",
  "toolReviewEnabled",
  "toolReviewRules",
  "toolReviewScreenModel",
  "toolReviewScreenModelFallbacks",
  "toolReviewSecondLookModel",
  "toolReviewSecondLookModelFallbacks",
  "compressionThresholdTokens",
  "idleCompactionEnabled",
  "idleCompactionLeadMinutes",
  "idleCompactionMinTokens",
  "personalAgentName"
] as const;

const MEMORY_KEYS = ["embedding", "dream"] as const;
const MEMORY_EMBEDDING_KEYS = ["model"] as const;
const MEMORY_DREAM_KEYS = ["enabled"] as const;
const MODEL_DEFAULT_KEYS = ["model", "reasoningEffort", "serviceTier", "modelFallbacks"] as const;

export function applyServerPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("server settings must be an object");
  if (Object.hasOwn(patch, "host")) {
    root.host = normalizeHost(patch.host, "server.host");
  }
  if (Object.hasOwn(patch, "port")) {
    root.port = normalizePort(patch.port, "server.port");
  }
}

/** Applies a provider settings patch onto an existing provider config object,
 *  validating display name, type, capabilities, credentials, and ACP config. */
export function applySingleProviderPatch(
  existing: JsonObject,
  providerPatch: JsonObject,
  label: string
): JsonObject {
  const target: JsonObject = { ...existing };
  if (Object.hasOwn(providerPatch, "name")) {
    if (providerPatch.name === null || providerPatch.name === "") {
      delete target.name;
    } else {
      const displayName = normalizeProviderDisplayName(providerPatch.name);
      if (!displayName) throw new Error(`${label}.name must be a single line of 1-60 characters`);
      target.name = displayName;
    }
  }
  setEnum(target, providerPatch, "type", PROVIDER_TYPES);
  if (!target.type) throw new Error(`${label}.type is required`);
  setString(target, providerPatch, "baseURL");
  setEnum(target, providerPatch, "billing", BILLING_VALUES);
  setProviderModels(target, providerPatch);
  // Only a custom provider chooses its models' API, or serves decision
  // models; the others have one API and chat models only.
  if (target.type !== "openai-compatible") dropCustomModelFields(target);
  if (target.type === "codex") {
    setCodexServiceTier(target, providerPatch);
    applyProviderProxyPatch(target, providerPatch, label);
    delete target.baseURL;
    delete target.apiKey;
    delete target.organizationId;
    delete target.acp;
  } else if (target.type === "acp") {
    const existingAcp = isJsonObject(target.acp) ? target.acp : {};
    const patchAcp = Object.hasOwn(providerPatch, "acp") && isJsonObject(providerPatch.acp)
      ? Object.fromEntries(Object.entries(providerPatch.acp).filter(([, v]) => v !== undefined))
      : {};
    if (Object.hasOwn(patchAcp, "env")) {
      assertValidAcpEnvPatch(patchAcp.env);
    }
    const mergedAcp = Object.hasOwn(providerPatch, "acp")
      ? (isJsonObject(providerPatch.acp) ? { ...existingAcp, ...patchAcp } : {})
      : existingAcp;
    const normalizedAcp = normalizeAcpProviderConfig(mergedAcp);
    target.acp = normalizedAcp;
    delete target.baseURL;
    delete target.proxy;
    delete target.apiKey;
    delete target.organizationId;
    if (normalizedAcp.preset === "codex") {
      setCodexServiceTier(target, providerPatch);
    } else {
      delete target.serviceTier;
    }
  } else {
    delete target.serviceTier;
    delete target.acp;
    applyProviderProxyPatch(target, providerPatch, label);
    setSecret(target, providerPatch, "apiKey", "clearApiKey");
    if (target.type === "kilo") {
      setString(target, providerPatch, "organizationId");
    } else {
      delete target.organizationId;
    }
  }
  return target;
}

function applyProviderProxyPatch(target: JsonObject, providerPatch: JsonObject, label: string): void {
  if (!Object.hasOwn(providerPatch, "proxy") || providerPatch.proxy === undefined) return;
  if (providerPatch.proxy === null) {
    delete target.proxy;
    return;
  }
  if (typeof providerPatch.proxy !== "string") {
    throw new Error(`${label}.proxy must be a string`);
  }
  const normalized = normalizeProviderProxy(providerPatch.proxy);
  if (!normalized) {
    delete target.proxy;
    return;
  }
  if (!isValidProviderProxy(normalized)) {
    throw new Error(`${label}.proxy must be empty, "direct", or an http(s)/socks5(h) proxy URL`);
  }
  target.proxy = normalized;
}

export function applyModelsPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("models settings must be an object");
  const section = sectionFor(root, "models");

  if (Object.hasOwn(patch, "default")) {
    if (!isJsonObject(patch.default)) throw new Error("models.default must be an object");
    const defaults = sectionFor(section, "default");
    setModelRef(defaults, patch.default, "model");
    setEnum(defaults, patch.default, "reasoningEffort", REASONING_EFFORTS);
    setServiceTier(defaults, patch.default);
    setAgentModelSelectionArray(defaults, patch.default, "modelFallbacks");
    keepKeys(defaults, MODEL_DEFAULT_KEYS);
  }

  if (Object.hasOwn(patch, "providers")) {
    if (!isJsonObject(patch.providers)) throw new Error("models.providers must be an object");
    const currentProviders = isJsonObject(section.providers) ? section.providers : {};
    const providers: JsonObject = {};
    for (const [provider, providerPatch] of Object.entries(patch.providers)) {
      if (!isValidProviderName(provider)) throw new Error(`invalid provider name: ${provider}`);
      if (!isJsonObject(providerPatch))
        throw new Error(`models.providers.${provider} must be an object`);
      const existing = isJsonObject(currentProviders[provider]) ? currentProviders[provider] : {};
      providers[provider] = applySingleProviderPatch(existing, providerPatch, `models.providers.${provider}`);
    }
    section.providers = providers;
  }

  if (Object.hasOwn(patch, "planModels")) applyPlanModels(section, patch.planModels);

  if (Object.hasOwn(patch, "prices")) {
    if (!isJsonObject(patch.prices)) throw new Error("models.prices must be an object");
    const prices = sectionFor(section, "prices");
    setBoolean(prices, patch.prices, "autoUpdate");
    keepKeys(prices, ["autoUpdate"]);
  }
}

/**
 * The models a ChatGPT sign-in listed, for a ChatGPT plan saved with none;
 * the first becomes the default model when none is set. Merged here, on the
 * file as it is when the save lands, because the sign-in can take minutes
 * and anything may have been saved meanwhile. A provider that has models, or
 * is gone or another type by then, is left as it is.
 */
function applyPlanModels(section: JsonObject, value: unknown) {
  if (!isJsonObject(value)) throw new Error("models.planModels must be an object");
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  if (!isValidProviderName(provider)) throw new Error("models.planModels.provider is invalid");
  if (!Array.isArray(value.models) || !value.models.every((id) => typeof id === "string" && id.trim())) {
    throw new Error("models.planModels.models must be model ids");
  }
  const ids = Array.from(new Set((value.models as string[]).map((id) => id.trim())));
  const providers = isJsonObject(section.providers) ? section.providers : {};
  const target = providers[provider];
  if (ids.length === 0 || !isJsonObject(target) || target.type !== "codex") return;
  if (Array.isArray(target.models) && target.models.length > 0) return;
  target.models = ids.map((id) => ({ id, input: ["text", "image"], supportsReasoning: true }));
  const defaults = sectionFor(section, "default");
  if (typeof defaults.model !== "string" || !defaults.model.trim()) defaults.model = `${provider}/${ids[0]}`;
}

const BILLING_VALUES: ReadonlySet<string> = new Set(PROVIDER_BILLING_VALUES);

function dropCustomModelFields(target: JsonObject) {
  if (!Array.isArray(target.models)) return;
  target.models = target.models.map((model) => {
    if (!isJsonObject(model) || (!Object.hasOwn(model, "protocol") && !Object.hasOwn(model, "kind"))) return model;
    const rest = { ...model };
    delete rest.protocol;
    delete rest.kind;
    return rest;
  });
}

export function applyAgentPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("agent settings must be an object");
  const section = sectionFor(root, "agent");

  setString(section, patch, "preferences");
  setAgentModelSelection(section, patch, "managerModel");
  setAgentModelSelectionArray(section, patch, "managerModelFallbacks");
  setAgentModelSelection(section, patch, "workerModel");
  setAgentModelSelectionArray(section, patch, "workerModelFallbacks");
  setAgentModelSelection(section, patch, "personalModel");
  setAgentModelSelectionArray(section, patch, "personalModelFallbacks");
  setAgentModelSelection(section, patch, "voiceAssistantModel");
  setAgentModelSelectionArray(section, patch, "voiceAssistantModelFallbacks");
  setAgentModelSelection(section, patch, "dreamModel");
  setAgentModelSelectionArray(section, patch, "dreamModelFallbacks");
  setAgentModelSelection(section, patch, "extractionModel");
  setAgentModelSelectionArray(section, patch, "extractionModelFallbacks");
  setAgentModelSelection(section, patch, "subagentModel");
  setAgentModelSelectionArray(section, patch, "subagentModelFallbacks");
  setAgentModelSelection(section, patch, "pageModel");
  setAgentModelSelectionArray(section, patch, "pageModelFallbacks");
  setAgentModelSelection(section, patch, "skillReviewModel");
  setAgentModelSelectionArray(section, patch, "skillReviewModelFallbacks");
  setBoolean(section, patch, "decisionsEnabled");
  setAgentModelSelection(section, patch, "decisionsModel");
  setAgentModelSelectionArray(section, patch, "decisionsModelFallbacks");
  setAgentModelSelection(section, patch, "managerRequestCheckModel");
  setAgentModelSelectionArray(section, patch, "managerRequestCheckModelFallbacks");
  setBoolean(section, patch, "managerRequestCheckEnabled");
  setAgentModelSelection(section, patch, "managerStopCheckModel");
  setAgentModelSelectionArray(section, patch, "managerStopCheckModelFallbacks");
  setBoolean(section, patch, "managerStopCheckEnabled");
  setAgentModelSelection(section, patch, "memoryRepeatCheckModel");
  setAgentModelSelectionArray(section, patch, "memoryRepeatCheckModelFallbacks");
  setBoolean(section, patch, "memoryRepeatCheckEnabled");
  setBoolean(section, patch, "toolReviewEnabled");
  setString(section, patch, "toolReviewRules");
  setAgentModelSelection(section, patch, "toolReviewScreenModel");
  setAgentModelSelectionArray(section, patch, "toolReviewScreenModelFallbacks");
  setAgentModelSelection(section, patch, "toolReviewSecondLookModel");
  setAgentModelSelectionArray(section, patch, "toolReviewSecondLookModelFallbacks");
  setPositiveNumber(section, patch, "compressionThresholdTokens", {
    min: SETTINGS_NUMBER_LIMITS.agent.compressionThresholdTokens.min,
    integer: true
  });
  setBoolean(section, patch, "idleCompactionEnabled");
  setWholeNumber(section, patch, "idleCompactionLeadMinutes", SETTINGS_NUMBER_LIMITS.agent.idleCompactionLeadMinutes);
  setWholeNumber(section, patch, "idleCompactionMinTokens", SETTINGS_NUMBER_LIMITS.agent.idleCompactionMinTokens);
  if (Object.hasOwn(patch, "personalAgentName")) {
    const value = patch.personalAgentName;
    if (value !== null && typeof value !== "string") throw new Error("personalAgentName must be a string");
    const name = normalizePersonalAgentName(value ?? "");
    if (name === null) throw new Error(`personalAgentName must be at most ${PERSONAL_AGENT_NAME_MAX} characters`);
    section.personalAgentName = name;
  }

  keepKeys(section, AGENT_KEYS);
}

export function applyMemoryPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("memory settings must be an object");
  const section = sectionFor(root, "memory");
  const embedding = sectionFor(section, "embedding");
  const dream = sectionFor(section, "dream");
  if (Object.hasOwn(patch, "embedding")) {
    if (!isJsonObject(patch.embedding)) throw new Error("memory.embedding must be an object");
    setString(embedding, patch.embedding, "model");
  }
  if (Object.hasOwn(patch, "dream")) {
    if (!isJsonObject(patch.dream)) throw new Error("memory.dream must be an object");
    setBoolean(dream, patch.dream, "enabled");
  }

  keepKeys(embedding, MEMORY_EMBEDDING_KEYS);
  keepKeys(dream, MEMORY_DREAM_KEYS);
  keepKeys(section, MEMORY_KEYS);
}

const VOICE_ENDPOINT_SET: ReadonlySet<string> = new Set(VOICE_ENDPOINT_VALUES);

export function applyVoicePatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("voice settings must be an object");
  const section = sectionFor(root, "voice");

  if (Object.hasOwn(patch, "provider") && patch.provider !== null && typeof patch.provider !== "string") {
    throw new Error("provider must be a string");
  }
  // Voice credentials are standalone; strip any legacy provider coupling on save.
  delete section.provider;
  setEnum(section, patch, "endpoint", VOICE_ENDPOINT_SET);
  setString(section, patch, "model");
  setString(section, patch, "voice");
  setString(section, patch, "language");
  setString(section, patch, "baseURL");
  setString(section, patch, "deployment");
  applyProviderProxyPatch(section, patch, "voice");
  setPositiveNumber(section, patch, "idleTimeoutMs", {
    min: SETTINGS_NUMBER_LIMITS.voice.idleTimeoutMs.min,
    integer: true
  });
  setPositiveNumber(section, patch, "maxSessionMs", {
    min: SETTINGS_NUMBER_LIMITS.voice.maxSessionMs.min,
    integer: true
  });
  setPositiveNumber(section, patch, "contextMessageCount", {
    min: SETTINGS_NUMBER_LIMITS.voice.contextMessageCount.min,
    max: SETTINGS_NUMBER_LIMITS.voice.contextMessageCount.max,
    integer: true
  });
  setSecret(section, patch, "apiKey", "clearApiKey");
}

/** The chat history limit, the one retention setting the page shows; the
 *  rest of the block is the file's and stays as it is. */
export function applyRetentionPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("retention settings must be an object");
  const section = sectionFor(root, "retention");
  setWholeNumber(section, patch, "chatMaxTableBytes", SETTINGS_NUMBER_LIMITS.retention.chatMaxTableBytes);
}

export function applyLoggingPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("logging settings must be an object");
  const section = sectionFor(root, "logging");
  if (Object.hasOwn(patch, "level")) {
    const raw = patch.level;
    if (raw === null) {
      delete section.level;
    } else if (typeof raw === "string") {
      const normalized = raw.trim().toLowerCase();
      if (!(LOG_LEVEL_VALUES as readonly string[]).includes(normalized)) {
        throw new Error(`logging.level must be one of ${LOG_LEVEL_VALUES.join(", ")}`);
      }
      section.level = normalized;
    } else if (raw !== undefined) {
      throw new Error(`logging.level must be one of ${LOG_LEVEL_VALUES.join(", ")}`);
    }
  }
  if (Object.hasOwn(patch, "streamTrace")) {
    const raw = patch.streamTrace;
    if (raw === null) {
      delete section.streamTrace;
    } else if (typeof raw === "boolean") {
      section.streamTrace = raw;
    } else if (raw !== undefined) {
      throw new Error("logging.streamTrace must be true or false");
    }
  }
}

export function applySchedulesPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("schedules settings must be an object");
  const section = sectionFor(root, "schedules");
  if (Object.hasOwn(patch, "enabled")) {
    const raw = patch.enabled;
    if (raw === null) {
      delete section.enabled;
    } else if (typeof raw === "boolean") {
      section.enabled = raw;
    } else if (raw !== undefined) {
      throw new Error("schedules.enabled must be true or false");
    }
  }
}

export function applySkillsPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("skills settings must be an object");
  const section = sectionFor(root, "skills");
  if (Object.hasOwn(patch, "extraDirs")) {
    const raw = patch.extraDirs;
    if (raw === null) {
      section.extraDirs = [];
    } else if (Array.isArray(raw)) {
      const seen = new Set<string>();
      const dirs: string[] = [];
      for (const item of raw) {
        if (typeof item !== "string" || !item.trim()) {
          throw new Error("skills.extraDirs must be a list of non-empty folder paths");
        }
        const trimmed = item.trim();
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          dirs.push(trimmed);
        }
      }
      section.extraDirs = dirs;
    } else if (raw !== undefined) {
      throw new Error("skills.extraDirs must be a list of non-empty folder paths");
    }
  }
}

export function pruneSettingsSections(root: JsonObject) {
  if (isJsonObject(root.models) && isJsonObject(root.models.default)) {
    keepKeys(root.models.default, MODEL_DEFAULT_KEYS);
  }
  if (isJsonObject(root.agent)) {
    keepKeys(root.agent, AGENT_KEYS);
  }
  if (isJsonObject(root.memory)) {
    if (isJsonObject(root.memory.embedding)) {
      keepKeys(root.memory.embedding, MEMORY_EMBEDDING_KEYS);
    }
    if (isJsonObject(root.memory.dream)) {
      keepKeys(root.memory.dream, MEMORY_DREAM_KEYS);
    }
    keepKeys(root.memory, MEMORY_KEYS);
  }
}

function keepKeys(section: JsonObject, allowed: readonly string[]) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(section)) {
    if (!allowedSet.has(key)) {
      delete section[key];
    }
  }
}
