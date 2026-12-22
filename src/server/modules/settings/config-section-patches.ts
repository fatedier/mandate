import {
  PROVIDER_TYPES,
  REASONING_EFFORTS,
  assertValidAcpEnvPatch,
  assertValidCodexClientNamePatch,
  isJsonObject,
  isValidProviderName,
  normalizeAcpProviderConfig,
  normalizeModelInputs,
  normalizeProviderType,
  type JsonObject
} from "../../config/normalizers.js";
import {
  PROVIDER_BILLING_VALUES,
  SETTINGS_NUMBER_LIMITS,
  VOICE_DELEGATION_MODE_VALUES,
  VOICE_ENDPOINT_VALUES,
  VOICE_QWEN_REGION_VALUES,
  isValidProviderProxy,
  isValidProviderQuotaPausePercent,
  isValidQwenWorkspaceId,
  normalizeProviderDisplayName,
  normalizeProviderProxy,
  providerSupportsDecision,
  providerSupportsEmbedding,
  providerSupportsOrganizationId,
  providerSupportsQuota,
  type AcpProviderConfig,
  type VoiceProviderType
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
  "fastModel",
  "fastModelFallbacks",
  "decisionModel",
  "judgementLlmModel",
  "judgementLlmModelFallbacks",
  "judgementLlmFollowFast",
  "toolReviewEnabled",
  "toolReviewRules",
  "compressionThresholdTokens",
  "idleCompactionEnabled",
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
  const normalizedType = normalizeProviderType(target.type);
  if (normalizedType) target.type = normalizedType;
  if (!target.type) throw new Error(`${label}.type is required`);
  setString(target, providerPatch, "baseURL");
  setEnum(target, providerPatch, "billing", BILLING_VALUES);
  setProviderModels(target, providerPatch);
  if (target.type === "codex") {
    setCodexServiceTier(target, providerPatch);
    applyProviderProxyPatch(target, providerPatch, label);
    delete target.baseURL;
    delete target.apiKey;
    delete target.organizationId;
    delete target.acp;
  } else if (target.type === "cindy") {
    applyProviderProxyPatch(target, providerPatch, label);
    delete target.serviceTier;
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
    if (Object.hasOwn(patchAcp, "clientName")) {
      assertValidCodexClientNamePatch(patchAcp.clientName);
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
    if (providerSupportsOrganizationId(typeof target.type === "string" ? target.type : undefined)) {
      setString(target, providerPatch, "organizationId");
    } else {
      delete target.organizationId;
    }
  }
  const supportsQuota = providerSupportsQuota({
    type: typeof target.type === "string" ? target.type : undefined,
    acp: isJsonObject(target.acp) ? (target.acp as Partial<AcpProviderConfig>) : undefined
  });
  if (supportsQuota) {
    if (Object.hasOwn(providerPatch, "quotaPauseBelowPercent") && providerPatch.quotaPauseBelowPercent !== undefined) {
      const raw = providerPatch.quotaPauseBelowPercent;
      if (raw === null) {
        delete target.quotaPauseBelowPercent;
      } else if (isValidProviderQuotaPausePercent(raw)) {
        target.quotaPauseBelowPercent = raw;
      } else {
        const { min, max } = SETTINGS_NUMBER_LIMITS.models.quotaPauseBelowPercent;
        throw new Error(`${label}.quotaPauseBelowPercent must be a whole number from ${min} to ${max}`);
      }
    }
  } else {
    delete target.quotaPauseBelowPercent;
  }
  // Drop unsupported protocol, kind, and quota threshold fields once type + ACP preset are finalized.
  dropUnsupportedModelFields(target, supportsQuota);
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
  if (!Array.isArray(value.models)) {
    throw new Error("models.planModels.models must be model ids");
  }
  const seen = new Set<string>();
  const entries: Array<{ id: string; input: string[]; supportsReasoning: boolean; kind?: "decision" | "embedding" }> = [];
  for (const raw of value.models) {
    if (typeof raw === "string") {
      const id = raw.trim();
      if (!id) throw new Error("models.planModels.models must be model ids");
      if (seen.has(id)) continue;
      seen.add(id);
      entries.push({ id, input: ["text", "image"], supportsReasoning: true });
      continue;
    }
    if (isJsonObject(raw) && typeof raw.id === "string" && raw.id.trim()) {
      const id = raw.id.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      const input = raw.input === undefined ? ["text", "image"] : normalizeModelInputs(raw.input);
      if (raw.supportsReasoning !== undefined && typeof raw.supportsReasoning !== "boolean") {
        throw new Error("models.planModels.models[].supportsReasoning must be a boolean");
      }
      if (raw.kind !== undefined && raw.kind !== null && raw.kind !== "decision" && raw.kind !== "embedding") {
        throw new Error("models.planModels.models[].kind must be decision or embedding");
      }
      entries.push({
        id,
        input,
        supportsReasoning: raw.supportsReasoning !== false,
        ...(raw.kind === "decision" || raw.kind === "embedding" ? { kind: raw.kind } : {})
      });
      continue;
    }
    throw new Error("models.planModels.models must be model ids");
  }
  const providers = isJsonObject(section.providers) ? section.providers : {};
  const target = providers[provider];
  if (entries.length === 0 || !isJsonObject(target) || (target.type !== "codex" && target.type !== "cindy")) return;
  if (Array.isArray(target.models) && target.models.length > 0) return;
  const providerType = String(target.type);
  target.models = entries.map((entry) => {
    if (entry.kind === "decision" && !providerSupportsDecision(providerType)) {
      const { kind: _dropped, ...rest } = entry;
      return rest;
    }
    if (entry.kind === "embedding" && !providerSupportsEmbedding(providerType)) {
      const { kind: _dropped, ...rest } = entry;
      return rest;
    }
    return entry;
  });
  const defaults = sectionFor(section, "default");
  const firstChat = entries.find((entry) => !entry.kind);
  if (firstChat && (typeof defaults.model !== "string" || !defaults.model.trim())) {
    defaults.model = `${provider}/${firstChat.id}`;
  }
}

const BILLING_VALUES: ReadonlySet<string> = new Set(PROVIDER_BILLING_VALUES);

function dropUnsupportedModelFields(target: JsonObject, supportsQuota = false) {
  const providerType = normalizeProviderType(target.type);
  const allowProtocol = providerType === "custom" || providerType === "cindy";
  const stripResponses = providerType === "custom";
  const allowDecision = providerSupportsDecision(providerType);
  const allowEmbedding = providerSupportsEmbedding(providerType);
  if (!Array.isArray(target.models)) return;
  target.models = target.models.map((model) => {
    if (!isJsonObject(model)) return model;
    const dropKind = Object.hasOwn(model, "kind")
      && ((model.kind === "decision" && !allowDecision)
        || (model.kind === "embedding" && !allowEmbedding)
        || (model.kind !== "decision" && model.kind !== "embedding"));
    const keptKind = !dropKind && (model.kind === "decision" || model.kind === "embedding");
    const dropProtocol = Object.hasOwn(model, "protocol")
      && (!allowProtocol || keptKind || (stripResponses && model.protocol === "responses"));
    const dropQuotaPause = Object.hasOwn(model, "quotaPauseBelowPercent") && !supportsQuota;
    if (!dropProtocol && !dropKind && !dropQuotaPause) return model;
    const rest = { ...model };
    if (dropProtocol) delete rest.protocol;
    if (dropKind) delete rest.kind;
    if (dropQuotaPause) delete rest.quotaPauseBelowPercent;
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
  setAgentModelSelection(section, patch, "fastModel");
  setAgentModelSelectionArray(section, patch, "fastModelFallbacks");
  setAgentModelSelection(section, patch, "decisionModel");
  setAgentModelSelection(section, patch, "judgementLlmModel");
  setAgentModelSelectionArray(section, patch, "judgementLlmModelFallbacks");
  setBoolean(section, patch, "judgementLlmFollowFast");
  const patchedExplicitJudge =
    (Object.hasOwn(patch, "judgementLlmModel") && section.judgementLlmModel !== undefined) ||
    (Object.hasOwn(patch, "judgementLlmModelFallbacks") && Array.isArray(section.judgementLlmModelFallbacks) && section.judgementLlmModelFallbacks.length > 0);
  if (Object.hasOwn(patch, "judgementLlmFollowFast") && patch.judgementLlmFollowFast === true && !patchedExplicitJudge) {
    delete section.judgementLlmModel;
    delete section.judgementLlmModelFallbacks;
  } else if (patchedExplicitJudge && patch.judgementLlmFollowFast !== true) {
    delete section.judgementLlmFollowFast;
  }
  if (section.judgementLlmFollowFast === false) {
    delete section.judgementLlmFollowFast;
  }
  setBoolean(section, patch, "toolReviewEnabled");
  setString(section, patch, "toolReviewRules");
  setPositiveNumber(section, patch, "compressionThresholdTokens", {
    min: SETTINGS_NUMBER_LIMITS.agent.compressionThresholdTokens.min,
    integer: true
  });
  setBoolean(section, patch, "idleCompactionEnabled");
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
const VOICE_QWEN_REGION_SET: ReadonlySet<string> = new Set(VOICE_QWEN_REGION_VALUES);
const VOICE_DELEGATION_MODE_SET: ReadonlySet<string> = new Set(VOICE_DELEGATION_MODE_VALUES);

const OPENAI_VOICE_PROFILE_KEYS = [
  "endpoint",
  "model",
  "voice",
  "baseURL",
  "deployment",
  "proxy",
  "delegationMode",
  "delegationModel",
  "delegationReasoningEffort",
  "delegationWebSearch",
  "apiKey"
] as const;

const QWEN_VOICE_PROFILE_KEYS = [
  "region",
  "workspaceId",
  "baseURL",
  "model",
  "voice",
  "proxy",
  "delegationMode",
  "delegationModel",
  "delegationWebSearch",
  "apiKey"
] as const;

const ALL_VOICE_PROFILE_FLAT_KEYS = [
  ...new Set([...OPENAI_VOICE_PROFILE_KEYS, ...QWEN_VOICE_PROFILE_KEYS])
] as const;

function applyOpenAiVoiceProfilePatch(target: JsonObject, patch: JsonObject, label: string) {
  setEnum(target, patch, "endpoint", VOICE_ENDPOINT_SET);
  setString(target, patch, "model");
  setString(target, patch, "voice");
  setString(target, patch, "baseURL");
  setString(target, patch, "deployment");
  applyProviderProxyPatch(target, patch, label);
  setEnum(target, patch, "delegationMode", VOICE_DELEGATION_MODE_SET);
  setString(target, patch, "delegationModel");
  setEnum(target, patch, "delegationReasoningEffort", REASONING_EFFORTS);
  setBoolean(target, patch, "delegationWebSearch");
  setSecret(target, patch, "apiKey", "clearApiKey");
}

function applyQwenVoiceProfilePatch(target: JsonObject, patch: JsonObject, label: string) {
  setEnum(target, patch, "region", VOICE_QWEN_REGION_SET);
  if (Object.hasOwn(patch, "workspaceId")) {
    const raw = patch.workspaceId;
    if (raw === null || raw === "") {
      delete target.workspaceId;
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) {
        delete target.workspaceId;
      } else if (!isValidQwenWorkspaceId(trimmed)) {
        throw new Error(`${label}.workspaceId must be a valid workspace ID (letters, digits, hyphens)`);
      } else {
        target.workspaceId = trimmed;
      }
    } else if (raw !== undefined) {
      throw new Error(`${label}.workspaceId must be a string`);
    }
  }
  setString(target, patch, "baseURL");
  setString(target, patch, "model");
  setString(target, patch, "voice");
  applyProviderProxyPatch(target, patch, label);
  setEnum(target, patch, "delegationMode", VOICE_DELEGATION_MODE_SET);
  setString(target, patch, "delegationModel");
  setBoolean(target, patch, "delegationWebSearch");
  setSecret(target, patch, "apiKey", "clearApiKey");
}

function copyFlatVoiceKeys(source: JsonObject, keys: readonly string[]): JsonObject {
  const out: JsonObject = {};
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
}

export function applyVoicePatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("voice settings must be an object");
  const section = sectionFor(root, "voice");

  if (Object.hasOwn(patch, "provider") && patch.provider !== null && typeof patch.provider !== "string") {
    throw new Error("provider must be a string");
  }

  const prevProvider: VoiceProviderType =
    typeof section.provider === "string" && section.provider.trim().toLowerCase() === "qwen"
      ? "qwen"
      : "openai";

  // Materialize per-provider profiles from legacy flat fields before mutating
  // so switching providers never discards existing saved credentials.
  const profiles = isJsonObject(section.profiles) ? { ...section.profiles } : {};
  const openAiProfile: JsonObject = isJsonObject(profiles.openai)
    ? { ...profiles.openai }
    : prevProvider === "openai"
      ? copyFlatVoiceKeys(section, OPENAI_VOICE_PROFILE_KEYS)
      : {};
  const qwenProfile: JsonObject = isJsonObject(profiles.qwen)
    ? { ...profiles.qwen }
    : prevProvider === "qwen"
      ? copyFlatVoiceKeys(section, QWEN_VOICE_PROFILE_KEYS)
      : {};

  let activeProvider: VoiceProviderType = prevProvider;
  if (Object.hasOwn(patch, "provider")) {
    const rawProvider = typeof patch.provider === "string" ? patch.provider.trim().toLowerCase() : "";
    activeProvider = rawProvider === "qwen" ? "qwen" : "openai";
  }

  // Keep `provider` omitted for default/legacy OpenAI values and persisted for `"qwen"`.
  if (activeProvider === "qwen") {
    section.provider = "qwen";
  } else {
    delete section.provider;
  }

  // Apply explicit nested profile patches first, if provided.
  if (Object.hasOwn(patch, "profiles")) {
    if (!isJsonObject(patch.profiles)) throw new Error("voice.profiles must be an object");
    if (Object.hasOwn(patch.profiles, "openai")) {
      if (!isJsonObject(patch.profiles.openai)) throw new Error("voice.profiles.openai must be an object");
      applyOpenAiVoiceProfilePatch(openAiProfile, patch.profiles.openai, "voice.profiles.openai");
    }
    if (Object.hasOwn(patch.profiles, "qwen")) {
      if (!isJsonObject(patch.profiles.qwen)) throw new Error("voice.profiles.qwen must be an object");
      applyQwenVoiceProfilePatch(qwenProfile, patch.profiles.qwen, "voice.profiles.qwen");
    }
  }

  // Apply flat profile fields onto the active provider's profile.
  if (activeProvider === "qwen") {
    applyQwenVoiceProfilePatch(qwenProfile, patch, "voice");
  } else {
    applyOpenAiVoiceProfilePatch(openAiProfile, patch, "voice");
  }

  // Shared settings across all voice providers.
  setString(section, patch, "language");
  setPositiveNumber(section, patch, "maxSessionMs", {
    min: SETTINGS_NUMBER_LIMITS.voice.maxSessionMs.min,
    integer: true
  });

  section.profiles = {
    openai: openAiProfile,
    qwen: qwenProfile
  };

  // Mirror the active profile onto top-level keys for seamless compatibility
  // with flat config readers and existing tests.
  for (const key of ALL_VOICE_PROFILE_FLAT_KEYS) {
    delete section[key];
  }
  const activeProfile = activeProvider === "qwen" ? qwenProfile : openAiProfile;
  const activeKeys = activeProvider === "qwen" ? QWEN_VOICE_PROFILE_KEYS : OPENAI_VOICE_PROFILE_KEYS;
  for (const key of activeKeys) {
    if (Object.hasOwn(activeProfile, key) && activeProfile[key] !== undefined) {
      section[key] = activeProfile[key];
    }
  }
}

/** The chat history limit, the one retention setting the page shows; the
 *  rest of the block is the file's and stays as it is. */
export function applyRetentionPatch(root: JsonObject, patch: unknown) {
  if (!isJsonObject(patch)) throw new Error("retention settings must be an object");
  const section = sectionFor(root, "retention");
  setWholeNumber(section, patch, "chatMaxTableBytes", SETTINGS_NUMBER_LIMITS.retention.chatMaxTableBytes);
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
