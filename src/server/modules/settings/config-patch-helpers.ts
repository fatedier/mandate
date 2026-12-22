import {
  MODEL_KIND_VALUES,
  MODEL_PROTOCOL_VALUES,
  SETTINGS_NUMBER_LIMITS,
  isValidModelQuotaPausePercent,
  parseModelPriceSetting
} from "../../../shared/settings.js";
import {
  isJsonObject,
  isValidProviderName,
  normalizeModelInputs,
  normalizeReasoningEffort,
  normalizeServiceTier,
  normalizeProviderServiceTier,
  REASONING_EFFORTS,
  SERVICE_TIERS,
  type JsonObject
} from "../../config/normalizers.js";

export function sectionFor(root: JsonObject, key: string): JsonObject {
  const existing = root[key];
  const section = isJsonObject(existing) ? { ...existing } : {};
  root[key] = section;
  return section;
}

// The rule every setter below follows: a key the patch leaves out is kept;
// null — and "" where `emptyClears` — removes it; anything else is what
// `convert` makes of it, which removes it too when that is undefined.
function patchKey(
  target: JsonObject,
  source: JsonObject,
  key: string,
  convert: (value: unknown) => unknown,
  emptyClears = false
) {
  if (!Object.hasOwn(source, key)) return;
  const value = source[key];
  const next = value === null || (emptyClears && value === "") ? undefined : convert(value);
  if (next === undefined) delete target[key];
  else target[key] = next;
}

export function setString(target: JsonObject, source: JsonObject, key: string) {
  patchKey(target, source, key, (value) => {
    if (typeof value !== "string") throw new Error(`${key} must be a string`);
    return value.trim();
  });
}

export function setBoolean(target: JsonObject, source: JsonObject, key: string) {
  patchKey(target, source, key, (value) => {
    if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
    return value;
  });
}

export function setCodexServiceTier(target: JsonObject, source: JsonObject) {
  patchKey(target, source, "serviceTier", (value) => {
    if (typeof value !== "string") throw new Error("serviceTier must be a string");
    return normalizeProviderServiceTier(value) || undefined;
  }, true);
}

/** A route step's tier: "" and null ask for none; one that is no tier is refused. */
export function setServiceTier(target: JsonObject, source: JsonObject) {
  patchKey(target, source, "serviceTier", (value) => serviceTierOf(value, "serviceTier") || undefined, true);
}

function serviceTierOf(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  if (!SERVICE_TIERS.has(value.trim().toLowerCase())) throw new Error(`${label} is not supported`);
  return normalizeServiceTier(value);
}

export function setModelRef(target: JsonObject, source: JsonObject, key: string) {
  patchKey(target, source, key, (value) => {
    if (typeof value !== "string") throw new Error(`${key} must be a string`);
    const trimmed = value.trim();
    if (!isModelRef(trimmed)) throw new Error(`${key} must use provider/model`);
    return trimmed;
  }, true);
}

export function setAgentModelSelection(target: JsonObject, source: JsonObject, key: string) {
  patchKey(target, source, key, (value) => normalizeAgentModelSelection(value, key), true);
}

export function setAgentModelSelectionArray(target: JsonObject, source: JsonObject, key: string) {
  patchKey(target, source, key, (value) => {
    if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
    const refs: JsonObject[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      const selection = normalizeAgentModelSelection(item, `${key} entries`);
      const model = String(selection.model);
      if (seen.has(model)) continue;
      refs.push(selection);
      seen.add(model);
    }
    return refs;
  });
}

export function setProviderModels(target: JsonObject, source: JsonObject) {
  const hasUpsert = Object.hasOwn(source, "upsertModels") && source.upsertModels !== undefined;
  const hasRemove = Object.hasOwn(source, "removeModels") && source.removeModels !== undefined;
  if (!hasUpsert && !hasRemove) {
    patchKey(target, source, "models", providerModels);
    return;
  }
  if (Object.hasOwn(source, "models") && source.models !== undefined) {
    throw new Error("Pass either `models` (full replacement) or `upsertModels`/`removeModels` (incremental), not both.");
  }
  const existingModels = Array.isArray(target.models) ? target.models : [];
  target.models = providerModels(mergeIncrementalProviderModels(existingModels, source.upsertModels, source.removeModels));
}

function mergeIncrementalProviderModels(
  existingModels: readonly unknown[],
  rawUpsert: unknown,
  rawRemove: unknown
): unknown[] {
  const removeSet = new Set<string>();
  if (rawRemove !== undefined) {
    if (!Array.isArray(rawRemove)) {
      throw new Error("removeModels must be an array of model id strings.");
    }
    for (const rawId of rawRemove) {
      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new Error("removeModels entries must be non-empty model id strings.");
      }
      removeSet.add(rawId.trim());
    }
  }

  const upsertList: Array<{ id: string; patch: JsonObject }> = [];
  const upsertSeen = new Set<string>();
  if (rawUpsert !== undefined) {
    if (!Array.isArray(rawUpsert)) {
      throw new Error("upsertModels must be an array of model objects.");
    }
    for (const entry of rawUpsert) {
      if (!isJsonObject(entry)) {
        throw new Error("upsertModels entries must be objects.");
      }
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id) {
        throw new Error("upsertModels[].id must be a non-empty string.");
      }
      if (upsertSeen.has(id)) {
        throw new Error(`duplicate model id in upsertModels: ${id}`);
      }
      if (removeSet.has(id)) {
        throw new Error(`model id "${id}" cannot appear in both upsertModels and removeModels.`);
      }
      upsertSeen.add(id);
      upsertList.push({ id, patch: entry });
    }
  }

  const merged: JsonObject[] = [];
  const indexById = new Map<string, number>();
  for (const item of existingModels) {
    if (!isJsonObject(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || removeSet.has(id)) continue;
    merged.push(structuredClone(item));
    indexById.set(id, merged.length - 1);
  }

  for (const { id, patch } of upsertList) {
    const existingIdx = indexById.get(id);
    if (existingIdx === undefined) {
      merged.push({ ...structuredClone(patch), id });
      indexById.set(id, merged.length - 1);
      continue;
    }
    const target = { ...merged[existingIdx]! };
    for (const [key, value] of Object.entries(patch)) {
      if (key === "id" || value === undefined) continue;
      target[key] = structuredClone(value);
    }
    merged[existingIdx] = target;
  }

  return merged;
}

function providerModels(value: unknown): JsonObject[] | undefined {
  if (!Array.isArray(value)) throw new Error("models must be an array");
  const models: JsonObject[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isJsonObject(entry)) throw new Error("models entries must be objects");
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) throw new Error("models[].id must be a non-empty string");
    if (seen.has(id)) throw new Error(`duplicate model id: ${id}`);
    const input = normalizeModelInputs(entry.input);
    if (
      Object.hasOwn(entry, "enabled") &&
      entry.enabled !== null &&
      entry.enabled !== undefined &&
      typeof entry.enabled !== "boolean"
    ) {
      throw new Error("models[].enabled must be a boolean");
    }
    if (
      Object.hasOwn(entry, "supportsReasoning") &&
      entry.supportsReasoning !== null &&
      typeof entry.supportsReasoning !== "boolean"
    ) {
      throw new Error("models[].supportsReasoning must be a boolean");
    }
    if (
      Object.hasOwn(entry, "protocol") &&
      entry.protocol !== null &&
      !(typeof entry.protocol === "string" && (MODEL_PROTOCOL_VALUES as readonly string[]).includes(entry.protocol))
    ) {
      throw new Error("models[].protocol must be responses, chat or messages");
    }
    if (
      Object.hasOwn(entry, "kind") &&
      entry.kind !== null &&
      !(typeof entry.kind === "string" && (MODEL_KIND_VALUES as readonly string[]).includes(entry.kind))
    ) {
      throw new Error("models[].kind must be decision or embedding");
    }
    const contextWindow = entry.contextWindowTokens;
    const contextWindowLimits = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens;
    if (
      contextWindow !== undefined && contextWindow !== null &&
      !(typeof contextWindow === "number" && Number.isInteger(contextWindow) && contextWindow >= contextWindowLimits.min && contextWindow <= contextWindowLimits.max)
    ) {
      throw new Error(`models[].contextWindowTokens must be whole tokens from ${contextWindowLimits.min} to ${contextWindowLimits.max}`);
    }
    const price = Object.hasOwn(entry, "price") && entry.price !== null ? parseModelPriceSetting(entry.price) : null;
    if (price && !price.ok) {
      throw new Error("models[].price must be { as: \"litellm:<model>\" } or { as: \"models.dev:<provider>/<model>\" } or input and output prices, each a number of USD per 1M tokens, 0 or more");
    }
    const quotaPauseBelow = entry.quotaPauseBelowPercent;
    const quotaPauseLimits = SETTINGS_NUMBER_LIMITS.models.quotaPauseBelowPercent;
    if (
      quotaPauseBelow !== undefined &&
      quotaPauseBelow !== null &&
      !isValidModelQuotaPausePercent(quotaPauseBelow)
    ) {
      throw new Error(`models[].quotaPauseBelowPercent must be a whole number from 0 to ${quotaPauseLimits.max}`);
    }
    models.push({
      id,
      input,
      ...(entry.enabled === false ? { enabled: false } : {}),
      ...(typeof entry.supportsReasoning === "boolean"
        ? { supportsReasoning: entry.supportsReasoning }
        : {}),
      // Keep explicit protocol values here; dropUnsupportedModelFields strips
      // "responses" on openai-compatible (its default) and removes protocol on
      // non-chat models or providers that don't support protocol overrides.
      ...(entry.protocol === "responses" || entry.protocol === "chat" || entry.protocol === "messages"
        ? { protocol: entry.protocol }
        : {}),
      ...(entry.kind === "decision" || entry.kind === "embedding" ? { kind: entry.kind } : {}),
      ...(price?.ok ? { price: price.value as unknown as JsonObject } : {}),
      ...(typeof contextWindow === "number" ? { contextWindowTokens: contextWindow } : {}),
      ...(typeof quotaPauseBelow === "number" ? { quotaPauseBelowPercent: quotaPauseBelow } : {})
    });
    seen.add(id);
  }
  return models.length > 0 ? models : undefined;
}

function normalizeAgentModelSelection(value: unknown, label: string): JsonObject {
  if (typeof value === "string") {
    const model = value.trim();
    if (!model) throw new Error(`${label} must use provider/model`);
    if (!isModelRef(model)) throw new Error(`${label} must use provider/model`);
    return { model, reasoningEffort: "provider-default" };
  }
  if (!isJsonObject(value)) throw new Error(`${label} must be a model selection`);
  const rawModel = value.model;
  if (typeof rawModel !== "string") throw new Error(`${label}.model must be a string`);
  const model = rawModel.trim();
  if (!model) throw new Error(`${label}.model must use provider/model`);
  if (!isModelRef(model)) throw new Error(`${label}.model must use provider/model`);
  if (
    Object.hasOwn(value, "reasoningEffort") &&
    value.reasoningEffort !== null &&
    typeof value.reasoningEffort !== "string"
  ) {
    throw new Error(`${label}.reasoningEffort must be a string`);
  }
  if (
    typeof value.reasoningEffort === "string" &&
    !REASONING_EFFORTS.has(value.reasoningEffort.trim().toLowerCase())
  ) {
    throw new Error(`${label}.reasoningEffort is not supported`);
  }
  const serviceTier = value.serviceTier === undefined || value.serviceTier === null
    ? ""
    : serviceTierOf(value.serviceTier, `${label}.serviceTier`);
  return {
    model,
    reasoningEffort: normalizeReasoningEffort(value.reasoningEffort),
    ...(serviceTier ? { serviceTier } : {})
  };
}

export function setEnum(target: JsonObject, source: JsonObject, key: string, allowed: ReadonlySet<string>) {
  patchKey(target, source, key, (value) => {
    if (typeof value !== "string") throw new Error(`${key} must be a string`);
    const normalized = value.trim().toLowerCase();
    if (!allowed.has(normalized)) throw new Error(`${key} is not supported`);
    return normalized;
  });
}

export function setPositiveNumber(
  target: JsonObject,
  source: JsonObject,
  key: string,
  opts: { min: number; max?: number; integer: boolean }
) {
  patchKey(target, source, key, (value) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number < opts.min) {
      throw new Error(`${key} must be at least ${opts.min}`);
    }
    if (opts.max !== undefined && number > opts.max) {
      throw new Error(`${key} must be at most ${opts.max}`);
    }
    return opts.integer ? Math.floor(number) : number;
  }, true);
}

/** A whole number within the limits, as sent: no coercion of strings,
 *  booleans or arrays, no rounding. Null clears the key. */
export function setWholeNumber(
  target: JsonObject,
  source: JsonObject,
  key: string,
  opts: { min: number; max?: number }
) {
  patchKey(target, source, key, (value) => {
    const inRange = typeof value === "number" && Number.isSafeInteger(value) && value >= opts.min && (opts.max === undefined || value <= opts.max);
    if (!inRange) {
      throw new Error(opts.max === undefined
        ? `${key} must be a whole number of at least ${opts.min}`
        : `${key} must be a whole number from ${opts.min} to ${opts.max}`);
    }
    return value;
  });
}

export function normalizeHost(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a listen address`);
  const host = value.trim();
  if (!host) throw new Error(`${label} must be a listen address`);
  return host;
}

export function normalizePort(value: unknown, label: string): number {
  const raw = typeof value === "string" ? value.trim() : value;
  const port = Number(raw);
  const limits = SETTINGS_NUMBER_LIMITS.server.port;
  if (!Number.isInteger(port) || port < limits.min || port > limits.max) {
    throw new Error(`${label} must be an integer between ${limits.min} and ${limits.max}`);
  }
  return port;
}

export function setSecret(target: JsonObject, source: JsonObject, key: string, clearKey: string) {
  if (source[clearKey] === true) {
    target[key] = "";
    return;
  }
  if (!Object.hasOwn(source, key)) return;
  const value = source[key];
  if (value === null) {
    target[key] = "";
    return;
  }
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  const trimmed = value.trim();
  if (trimmed) target[key] = trimmed;
}

function isModelRef(value: string) {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return false;
  return isValidProviderName(value.slice(0, slash));
}
