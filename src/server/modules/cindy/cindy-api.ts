import { globalHttpClient, type HttpClient } from "../../platform/http/http-client.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import { resolveDataDir } from "../../platform/fs/data-dir.js";
import { errorText } from "../../../shared/error-text.js";
import { isRecord } from "../../../shared/guards.js";
import {
  DEFAULT_MODEL_INPUTS,
  SETTINGS_NUMBER_LIMITS,
  cindyProtocolForWireApi,
  fallbackCindyModelProtocol,
  isLikelyEmbeddingModelId,
  type CindyAuthRealm,
  type ModelInputType
} from "../../../shared/settings.js";
import type {
  CindyAuthProvidersDto,
  CindyBalanceDto,
  CindySocialProvider,
  CindySsoConnectionDto,
  CindySsoDiscoveryDto,
  ProviderModelCatalogItem
} from "../../../shared/api/settings.js";
import type { LlmApi } from "../../../shared/llm-api.js";
import { cindyEndpointsForRealm, isCindyAuthRealm } from "./cindy-endpoints.js";
import { CINDY_PLACEHOLDER_ORIGIN, createCindyGatewayFetch } from "./cindy-fetch.js";
import {
  CINDY_AUTH_MESSAGES,
  cindySignInKey,
  extractCindyModelWireApi,
  fetchCindyByokProvidersRaw,
  fetchCindyModelAccessJson,
  getCindyAuthProfile,
  isCindyAutoGroupModelId,
  isCindyByokModelId,
  isCindyByokProviderUpstreamLocked,
  pruneCindyByokCredentials,
  resolveCindyAccess,
  sameCindySignIn,
  updateCindyAuthProfileChecked,
  type CindyAuthProfile,
  type CindyAuthStoreSource
} from "./cindy-auth-store.js";

const MODELS_SYNC_PATH = "/api/model-access/models?schemaVersion=5";
const GATEWAY_MODELS_PATH = "/v1/models";
const GATEWAY_MODELS_TIMEOUT_MS = 10_000;
const MODEL_CAPABILITIES_HEADER = "display_pricing,evaluation,exchange_rate";
const SOCIAL_PROVIDERS = new Set<string>(["wechat", "google", "apple"]);
const SSO_PROTOCOLS = new Set<string>(["oidc", "saml", "cas"]);

export class CindyApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "CindyApiError";
    this.code = code;
    this.status = status;
  }
}

export function extractCindyError(body: unknown, fallbackMessage: string): { code: string; message: string } {
  if (isRecord(body)) {
    const nested = isRecord(body.error) ? body.error : null;
    const code = (typeof nested?.code === "string" && nested.code)
      || (typeof body.code === "string" && body.code)
      || "REQUEST_FAILED";
    const message = (typeof nested?.message === "string" && nested.message.trim())
      || (typeof body.message === "string" && body.message.trim())
      || fallbackMessage;
    return { code, message };
  }
  return { code: "REQUEST_FAILED", message: fallbackMessage };
}

export async function cindyJsonPost(
  url: string,
  body: Record<string, unknown>,
  httpClient: HttpClient = globalHttpClient,
  opts: { token?: string; signal?: AbortSignal } = {}
): Promise<unknown> {
  const res = await httpClient.fetch(url, {
    method: "POST",
    headers: withMandateUserAgent({
      "content-type": "application/json",
      accept: "application/json",
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {})
    }),
    body: JSON.stringify(body),
    ...(opts.signal ? { signal: opts.signal } : {})
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const { code, message } = extractCindyError(data, `Cindy request failed (HTTP ${res.status}).`);
    throw new CindyApiError(code, res.status, message);
  }
  return data;
}

export async function fetchCindyAuthProviders(
  realm: CindyAuthRealm,
  httpClient: HttpClient = globalHttpClient
): Promise<CindyAuthProvidersDto> {
  const { authApiBaseUrl } = cindyEndpointsForRealm(realm);
  const res = await httpClient.fetch(`${authApiBaseUrl}/api/auth/providers`, {
    method: "GET",
    headers: withMandateUserAgent({ accept: "application/json" })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !isRecord(data)) {
    const { code, message } = extractCindyError(data, `Could not read Cindy auth providers (HTTP ${res.status}).`);
    throw new CindyApiError(code, res.status, message);
  }
  const region = isCindyAuthRealm(data.region) ? data.region : realm;
  const social = Array.isArray(data.social)
    ? data.social.filter((s): s is CindySocialProvider => typeof s === "string" && SOCIAL_PROVIDERS.has(s))
    : [];
  const captcha = isRecord(data.captcha) ? data.captcha : null;
  const requiredFor = Array.isArray(captcha?.requiredFor) ? captcha.requiredFor : [];
  return {
    region,
    phone: data.phone === true,
    email: data.email === true,
    social,
    emailRequiresCaptcha: requiredFor.includes("email_request_code")
  };
}

export async function requestCindyPhoneCode(
  realm: CindyAuthRealm,
  phone: string,
  httpClient: HttpClient = globalHttpClient
): Promise<void> {
  const { authApiBaseUrl } = cindyEndpointsForRealm(realm);
  await cindyJsonPost(`${authApiBaseUrl}/api/auth/phone/request-code`, { phone }, httpClient);
}

async function discoverSsoInRealm(
  realm: CindyAuthRealm,
  org: string,
  httpClient: HttpClient
): Promise<CindySsoDiscoveryDto> {
  const { authApiBaseUrl } = cindyEndpointsForRealm(realm);
  const data = await cindyJsonPost(`${authApiBaseUrl}/api/auth/sso/discovery`, { org }, httpClient);
  if (!isRecord(data) || !isCindyAuthRealm(data.region) || typeof data.orgName !== "string") {
    throw new CindyApiError("INVALID_RESPONSE", 502, "Cindy SSO discovery returned an invalid response.");
  }
  if (data.region !== realm) {
    throw new CindyApiError("REGION_MISMATCH", 502, `Cindy SSO region mismatch (${realm} vs ${data.region}).`);
  }
  const connections: CindySsoConnectionDto[] = [];
  if (Array.isArray(data.connections)) {
    for (const item of data.connections) {
      if (
        isRecord(item) &&
        typeof item.connectionId === "string" && item.connectionId.trim() &&
        typeof item.protocol === "string" && SSO_PROTOCOLS.has(item.protocol) &&
        typeof item.connectionName === "string"
      ) {
        connections.push({
          connectionId: item.connectionId.trim(),
          protocol: item.protocol as CindySsoConnectionDto["protocol"],
          connectionName: item.connectionName.trim() || item.protocol.toUpperCase()
        });
      }
    }
  }
  if (connections.length === 0) {
    throw new CindyApiError("ORG_SSO_NOT_FOUND", 404, "Enterprise exists but has no SSO connection enabled.");
  }
  return { region: data.region, orgName: data.orgName.trim() || org, connections };
}

/** Discovers an enterprise SSO configuration across both CN and Global realms.
 *  Accepts an org slug, company domain, or work email (extracting the domain). */
export async function discoverCindySsoOrg(
  rawInput: string,
  httpClient: HttpClient = globalHttpClient
): Promise<CindySsoDiscoveryDto> {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new CindyApiError("INVALID_INPUT", 400, "Enter an organization ID, domain, or work email.");
  const atIndex = trimmed.indexOf("@");
  const org = atIndex > 0 && atIndex < trimmed.length - 1 ? trimmed.slice(atIndex + 1).toLowerCase() : trimmed;

  const [cn, global] = await Promise.allSettled([
    discoverSsoInRealm("cn", org, httpClient),
    discoverSsoInRealm("global", org, httpClient)
  ]);

  const isNotFound = (reason: unknown) =>
    reason instanceof CindyApiError && (reason.code === "ORG_SSO_NOT_FOUND" || reason.status === 404);

  if (cn.status === "fulfilled" && global.status === "fulfilled") {
    throw new CindyApiError("ORG_REALM_AMBIGUOUS", 409, "Enterprise identifier matched both China and Global regions.");
  }
  if (cn.status === "fulfilled" && (global.status === "rejected" && isNotFound(global.reason))) {
    return cn.value;
  }
  if (global.status === "fulfilled" && (cn.status === "rejected" && isNotFound(cn.reason))) {
    return global.value;
  }
  if (cn.status === "rejected" && global.status === "rejected" && isNotFound(cn.reason) && isNotFound(global.reason)) {
    throw new CindyApiError("ORG_SSO_NOT_FOUND", 404, `No Cindy enterprise SSO found for "${org}".`);
  }
  // If one region succeeded while the other had a transient network failure, fail closed per Cindy realm routing contract.
  throw new CindyApiError("ORG_REALM_UNAVAILABLE", 503, "Unable to verify the enterprise auth region. Try again.");
}

export function fallbackCindyModelApi(modelId: string): LlmApi {
  const lower = modelId.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (bare.startsWith("claude-") || bare.startsWith("opus") || bare.startsWith("sonnet") || bare.startsWith("haiku")) {
    return "messages";
  }
  if (bare.startsWith("gpt-") || /^o[134](?:$|[-.])/.test(bare) || bare.startsWith("gemini-")) {
    return "responses";
  }
  return "chat";
}

export interface CindyModelsResult {
  models: ProviderModelCatalogItem[];
  accountTier?: string;
  /** True when the discovered model-to-wire-API mapping changed the effective
   *  protocol for at least one model, requiring runtime provider rebuild. */
  modelApisChanged: boolean;
}

function effectiveCindyApisChanged(
  prev: Record<string, LlmApi> | undefined,
  next: Record<string, LlmApi>
): boolean {
  const prevMap = prev ?? {};
  const keys = new Set([...Object.keys(prevMap), ...Object.keys(next)]);
  for (const id of keys) {
    const before = prevMap[id] ?? fallbackCindyModelApi(id);
    const after = next[id] ?? fallbackCindyModelApi(id);
    if (before !== after) return true;
  }
  return false;
}

function parseCindyContextWindow(raw: Record<string, unknown>): number | undefined {
  const limits = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens;
  const topProvider = isRecord(raw.top_provider) ? raw.top_provider : null;
  const limit = isRecord(raw.limit) ? raw.limit : isRecord(raw.limits) ? raw.limits : null;
  const candidates = [
    raw.context_length,
    raw.contextLength,
    raw.context_window,
    raw.contextWindow,
    raw.max_input_tokens,
    raw.maxInputTokens,
    raw.max_context_length,
    topProvider?.context_length,
    limit?.context,
    limit?.input
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isInteger(value) && value >= limits.min && value <= limits.max) {
      return value;
    }
  }
  return undefined;
}

function nonChatCatalogItem(id: string, mode: string): ProviderModelCatalogItem | null {
  if (mode === "evaluation") {
    return {
      id,
      input: ["text"],
      supportsReasoning: false,
      kind: "decision",
      declared: { image: false, reasoning: false }
    };
  }
  if (mode === "embedding" || mode === "embeddings") {
    return {
      id,
      input: ["text"],
      supportsReasoning: false,
      kind: "embedding",
      declared: { image: false, reasoning: false }
    };
  }
  return null;
}

const GATEWAY_REASONING_PARAMETERS = ["reasoning", "include_reasoning", "reasoning_effort"] as const;
const GATEWAY_CHAT_PARAMETERS = new Set<string>([
  ...GATEWAY_REASONING_PARAMETERS,
  "tools",
  "tool_choice",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "structured_outputs",
  "stop"
]);

/** Conservative bare-name heuristic for clearly non-chat models (audio, speech,
 *  image/video generation, realtime, rerank, moderation) when gateway `/v1/models`
 *  omits `mode` and neither catalog supplies a bare-name template. */
const UNSUPPORTED_NON_CHAT_MODEL_ID_RE =
  /(?:^|[_-])(?:whisper|tts|dall-e|gpt-image|sora|omni-moderation|text-moderation)(?:$|[_.-])|(?:^|[_-])(?:bge-)?rerank(?:er)?(?:$|[_.-])|(?:[_-])(?:realtime|transcribe)(?:$|[_.-])/i;

type TriHint<T> = T | "conflict" | undefined;

type BareModelTemplate =
  | {
      kind: "chat";
      hasImage: TriHint<boolean>;
      supportsReasoning: TriHint<boolean>;
      wireApi: TriHint<LlmApi>;
    }
  | {
      kind: "decision" | "embedding" | "unsupported";
    }
  | {
      kind: "conflict";
    };

function mergeTriHint<T>(existing: TriHint<T>, next: T | undefined): TriHint<T> {
  if (existing === "conflict" || next === undefined) return existing;
  if (existing === undefined) return next;
  return existing === next ? existing : "conflict";
}

interface ControlPlaneSnapshot {
  gen: number;
  seen: Set<string>;
  models: ProviderModelCatalogItem[];
  modelApis: Record<string, LlmApi>;
  /** Cached or removed BYOK model IDs excluded from gateway `/v1/models`
   *  supplementation so removed/degraded BYOK groups are never guessed as platform chat. */
  excludedGatewayIds: Set<string>;
  /** Preserved BYOK wire APIs carried forward when `/byok/providers` soft-degraded. */
  preservedByokApis: Record<string, LlmApi>;
  bareTemplates: Map<string, BareModelTemplate>;
  byokAuthoritative: boolean;
  byokModelProviders: Record<string, string>;
  accountTier?: string;
}

function cloneBareTemplates(
  source: ReadonlyMap<string, BareModelTemplate>
): Map<string, BareModelTemplate> {
  const out = new Map<string, BareModelTemplate>();
  for (const [k, v] of source) {
    out.set(k, { ...v });
  }
  return out;
}

interface GatewayRawEntry {
  raw: Record<string, unknown>;
  requiresPayment: boolean;
}

interface GatewaySnapshot {
  gen: number;
  entries: Map<string, GatewayRawEntry>;
}

interface CommittedCatalog {
  controlPlaneGen: number;
  models: ProviderModelCatalogItem[];
  gatewayEntries: Map<string, GatewayRawEntry>;
  gatewayBareTemplates: Map<string, BareModelTemplate>;
  accountTier?: string;
}

interface RefreshGenState {
  next: number;
  inFlight: number;
  signInKey: string;
  controlPlane: ControlPlaneSnapshot | null;
  gateway: GatewaySnapshot | null;
  committedCatalog: CommittedCatalog | null;
}

const refreshGenByPath = new Map<string, RefreshGenState>();
const refreshGenByStore = new WeakMap<object, Map<string, RefreshGenState>>();

function acquireRefreshGenState(providerName: string, source: CindyAuthStoreSource): RefreshGenState {
  const key = providerName.trim();
  if (typeof source === "string") {
    const composite = `${source}\0${key}`;
    let state = refreshGenByPath.get(composite);
    if (!state) {
      state = { next: 0, inFlight: 0, signInKey: "", controlPlane: null, gateway: null, committedCatalog: null };
      refreshGenByPath.set(composite, state);
    }
    state.inFlight += 1;
    return state;
  }
  let byProvider = refreshGenByStore.get(source);
  if (!byProvider) {
    byProvider = new Map<string, RefreshGenState>();
    refreshGenByStore.set(source, byProvider);
  }
  let state = byProvider.get(key);
  if (!state) {
    state = { next: 0, inFlight: 0, signInKey: "", controlPlane: null, gateway: null, committedCatalog: null };
    byProvider.set(key, state);
  }
  state.inFlight += 1;
  return state;
}

function releaseRefreshGenState(providerName: string, source: CindyAuthStoreSource, state: RefreshGenState): void {
  state.inFlight = Math.max(0, state.inFlight - 1);
  if (state.inFlight > 0) return;
  const key = providerName.trim();
  if (typeof source === "string") {
    const composite = `${source}\0${key}`;
    if (refreshGenByPath.get(composite) === state) refreshGenByPath.delete(composite);
    return;
  }
  const byProvider = refreshGenByStore.get(source);
  if (byProvider?.get(key) === state) {
    byProvider.delete(key);
    if (byProvider.size === 0) refreshGenByStore.delete(source);
  }
}

function syncRefreshStateSignIn(state: RefreshGenState, signInKey: string): void {
  if (state.signInKey !== signInKey) {
    state.signInKey = signInKey;
    state.controlPlane = null;
    state.gateway = null;
    state.committedCatalog = null;
  }
}

function mergeGatewayEntry(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (key === "id" || value === undefined || value === null) continue;
    const prev = merged[key];
    if (
      prev === undefined
      || prev === null
      || (typeof prev === "string" && !prev.trim())
      || (Array.isArray(prev) && prev.length === 0 && Array.isArray(value) && value.length > 0)
    ) {
      merged[key] = value;
    } else if (isRecord(prev) && isRecord(value)) {
      merged[key] = mergeGatewayEntry(prev, value);
    }
  }
  return merged;
}

function collectGatewayEntries(data: readonly unknown[]): Map<string, GatewayRawEntry> {
  const entries = new Map<string, GatewayRawEntry>();
  for (const raw of data) {
    if (!isRecord(raw) || typeof raw.id !== "string") continue;
    const id = raw.id.trim();
    if (!id) continue;
    const requiresPayment = raw.availability === "requires_payment";
    const prev = entries.get(id);
    if (!prev) {
      entries.set(id, { raw, requiresPayment });
    } else {
      entries.set(id, {
        raw: mergeGatewayEntry(prev.raw, raw),
        requiresPayment: prev.requiresPayment || requiresPayment
      });
    }
  }
  return entries;
}

function collectGatewayBareTemplates(
  entries: ReadonlyMap<string, GatewayRawEntry>
): Map<string, BareModelTemplate> {
  const templates = new Map<string, BareModelTemplate>();
  for (const [id, entry] of entries) {
    const raw = entry.raw;
    const modalities = isRecord(raw.modalities) ? raw.modalities : null;
    const architecture = isRecord(raw.architecture) ? raw.architecture : null;
    const inputModalities = nonEmptyLowerStrings(modalities?.input) ?? nonEmptyLowerStrings(architecture?.input_modalities);
    if (inputModalities && !inputModalities.includes("text")) {
      recordBareModelTemplate(templates, id, { kind: "unsupported" });
      continue;
    }
    const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
    const nonChat = nonChatCatalogItem(id, mode);
    if (nonChat) {
      recordBareModelTemplate(templates, id, {
        kind: nonChat.kind === "decision" ? "decision" : "embedding"
      });
      continue;
    }
    if (mode && mode !== "chat" && mode !== "responses") {
      recordBareModelTemplate(templates, id, { kind: "unsupported" });
      continue;
    }
    const outputModalities = nonEmptyLowerStrings(modalities?.output) ?? nonEmptyLowerStrings(architecture?.output_modalities);
    if (outputModalities) {
      const isEmbeddingOutput = outputModalities.every((m) => m === "embedding" || m === "embeddings");
      if (isEmbeddingOutput || !outputModalities.includes("text")) {
        recordBareModelTemplate(templates, id, {
          kind: isEmbeddingOutput ? "embedding" : "unsupported"
        });
        continue;
      }
    }
    if (mode === "chat" || mode === "responses" || extractCindyModelWireApi(raw) !== undefined) {
      recordBareModelTemplate(templates, id, { kind: "chat" });
    }
  }
  return templates;
}

function assembleCindyCatalog(
  cp: ControlPlaneSnapshot,
  gw: GatewaySnapshot | null
): {
  models: ProviderModelCatalogItem[];
  gatewayEntries: Map<string, GatewayRawEntry>;
  gatewayBareTemplates: Map<string, BareModelTemplate>;
  modelApis: Record<string, LlmApi>;
} {
  const models: ProviderModelCatalogItem[] = [...cp.models];
  const gatewayEntries = new Map<string, GatewayRawEntry>();
  const modelApis: Record<string, LlmApi> = { ...cp.preservedByokApis, ...cp.modelApis };
  if (!gw) {
    return { models, gatewayEntries, gatewayBareTemplates: new Map(), modelApis };
  }
  const gatewayBareTemplates = collectGatewayBareTemplates(gw.entries);
  for (const [id, entry] of gw.entries) {
    // Never admit unauthorized `byok-*` or `auto/*` group entries from LiteLLM
    // `/v1/models`, and never overwrite preserved or removed BYOK IDs.
    if (
      cp.seen.has(id)
      || cp.excludedGatewayIds.has(id)
      || entry.requiresPayment
      || isCindyByokModelId(id)
      || isCindyAutoGroupModelId(id)
    ) {
      continue;
    }
    const mode = typeof entry.raw.mode === "string" ? entry.raw.mode.trim().toLowerCase() : "";
    const parsed = parseGatewayModel(entry.raw, id, mode, cp.bareTemplates, gatewayBareTemplates);
    if (!parsed) continue;
    models.push(parsed.item);
    gatewayEntries.set(id, entry);
    if (parsed.wireApi) modelApis[id] = parsed.wireApi;
  }
  return { models, gatewayEntries, gatewayBareTemplates, modelApis };
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function nonEmptyLowerStrings(value: unknown): string[] | undefined {
  const arr = stringArray(value)?.map((m) => m.trim().toLowerCase()).filter(Boolean);
  return arr && arr.length > 0 ? arr : undefined;
}

function bareModelName(id: string): string {
  const slash = id.lastIndexOf("/");
  return (slash >= 0 ? id.slice(slash + 1) : id).trim().toLowerCase();
}

function recordBareModelTemplate(
  templates: Map<string, BareModelTemplate>,
  id: string,
  next:
    | { kind: "chat"; hasImage?: boolean; supportsReasoning?: boolean; wireApi?: LlmApi }
    | { kind: "decision" | "embedding" | "unsupported" }
): void {
  const bare = bareModelName(id);
  if (!bare) return;
  const existing = templates.get(bare);
  if (!existing) {
    templates.set(
      bare,
      next.kind === "chat"
        ? {
            kind: "chat",
            hasImage: next.hasImage,
            supportsReasoning: next.supportsReasoning,
            wireApi: next.wireApi
          }
        : { kind: next.kind }
    );
    return;
  }
  if (existing.kind === "conflict") return;
  if (existing.kind !== next.kind) {
    templates.set(bare, { kind: "conflict" });
    return;
  }
  if (existing.kind === "chat" && next.kind === "chat") {
    existing.hasImage = mergeTriHint(existing.hasImage, next.hasImage);
    existing.supportsReasoning = mergeTriHint(existing.supportsReasoning, next.supportsReasoning);
    existing.wireApi = mergeTriHint(existing.wireApi, next.wireApi);
  }
}

function parseGatewayModel(
  raw: Record<string, unknown>,
  id: string,
  mode: string,
  bareTemplates: ReadonlyMap<string, BareModelTemplate>,
  gatewayBareTemplates?: ReadonlyMap<string, BareModelTemplate>
): { item: ProviderModelCatalogItem; wireApi?: LlmApi } | null {
  const modalities = isRecord(raw.modalities) ? raw.modalities : null;
  const architecture = isRecord(raw.architecture) ? raw.architecture : null;
  const inputModalities = nonEmptyLowerStrings(modalities?.input) ?? nonEmptyLowerStrings(architecture?.input_modalities);
  // Chat, decision, and Memory embedding models all require text input.
  if (inputModalities && !inputModalities.includes("text")) {
    return null;
  }

  const nonChat = nonChatCatalogItem(id, mode);
  if (nonChat) return { item: nonChat };

  if (mode && mode !== "chat" && mode !== "responses") {
    return null;
  }

  const outputModalities = nonEmptyLowerStrings(modalities?.output) ?? nonEmptyLowerStrings(architecture?.output_modalities);
  const explicitEmbeddingOutput = outputModalities !== undefined
    && outputModalities.every((m) => m === "embedding" || m === "embeddings");
  if (explicitEmbeddingOutput) {
    return { item: nonChatCatalogItem(id, "embedding")! };
  }
  if (outputModalities && !outputModalities.includes("text")) {
    return null;
  }

  const bare = bareModelName(id);
  const template = bareTemplates.get(bare);
  const kindTemplate = template ?? gatewayBareTemplates?.get(bare);
  const explicitWireApi = extractCindyModelWireApi(raw);
  const supportedParameters = stringArray(raw.supported_parameters);
  const perAgent = isRecord(raw.perAgent) ? raw.perAgent : null;
  const pi = perAgent && isRecord(perAgent.pi) ? perAgent.pi : null;
  const explicitEfforts = Array.isArray(pi?.efforts)
    ? pi.efforts
    : Array.isArray(raw.efforts)
      ? raw.efforts
      : null;
  const hasExplicitChatSignal =
    explicitWireApi !== undefined
    || (explicitEfforts !== null && explicitEfforts.length > 0)
    || (supportedParameters?.some((p) => GATEWAY_CHAT_PARAMETERS.has(p)) ?? false);

  if (!mode && !hasExplicitChatSignal) {
    if (kindTemplate && kindTemplate.kind !== "chat" && kindTemplate.kind !== "conflict") {
      if (kindTemplate.kind === "decision") return { item: nonChatCatalogItem(id, "evaluation")! };
      if (kindTemplate.kind === "embedding") return { item: nonChatCatalogItem(id, "embedding")! };
      return null;
    }
    if (kindTemplate?.kind !== "chat") {
      if (!outputModalities && isLikelyEmbeddingModelId(bare)) {
        return { item: nonChatCatalogItem(id, "embedding")! };
      }
      if (UNSUPPORTED_NON_CHAT_MODEL_ID_RE.test(bare)) {
        return null;
      }
    }
  }

  // Gateway-only chat/responses models (including BYOK entries where `mode` is omitted).
  const chatTemplate = template?.kind === "chat" ? template : null;

  const declared: { image?: boolean; reasoning?: boolean } = {};
  if (inputModalities) declared.image = inputModalities.includes("image");
  if (explicitEfforts) {
    declared.reasoning = explicitEfforts.length > 0;
  } else if (supportedParameters) {
    declared.reasoning = GATEWAY_REASONING_PARAMETERS.some((p) => supportedParameters.includes(p));
  }

  const templateHasImage = chatTemplate && chatTemplate.hasImage !== "conflict" ? chatTemplate.hasImage : undefined;
  const templateReasoning = chatTemplate && chatTemplate.supportsReasoning !== "conflict" ? chatTemplate.supportsReasoning : undefined;
  const templateWireApi = chatTemplate && chatTemplate.wireApi !== "conflict" ? chatTemplate.wireApi : undefined;

  const hasImage = declared.image ?? templateHasImage ?? true;
  const supportsReasoning = declared.reasoning ?? templateReasoning ?? true;
  // Keep partial explicit declarations aligned with inherited `false` defaults
  // so EditModelDialog's "Use provider's values" reset matches the catalog row.
  if (Object.keys(declared).length > 0) {
    if (declared.image === undefined && templateHasImage === false) declared.image = false;
    if (declared.reasoning === undefined && templateReasoning === false) declared.reasoning = false;
  }
  const wireApi =
    explicitWireApi
    ?? (mode === "responses" ? "responses" : undefined)
    ?? templateWireApi
    ?? fallbackCindyModelApi(id);

  const contextWindowTokens = parseCindyContextWindow(raw);
  const protocol = cindyProtocolForWireApi(wireApi) ?? fallbackCindyModelProtocol(id);
  return {
    item: {
      id,
      input: hasImage ? [...DEFAULT_MODEL_INPUTS] : ["text"],
      supportsReasoning,
      protocol,
      ...(Object.keys(declared).length > 0 ? { declared } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
    },
    wireApi
  };
}

function ingestControlPlaneModelEntry(
  raw: unknown,
  state: {
    seen: Set<string>;
    models: ProviderModelCatalogItem[];
    modelApis: Record<string, LlmApi>;
    bareTemplates: Map<string, BareModelTemplate>;
  },
  onAdmitted?: (id: string) => void
): void {
  if (!isRecord(raw) || typeof raw.id !== "string") return;
  const id = raw.id.trim();
  if (!id || state.seen.has(id)) return;
  // Mark every control-plane ID as seen so gateway `/v1/models`
  // supplementation cannot reintroduce payment-gated or unsupported models
  // that the control plane excluded for this account.
  state.seen.add(id);
  if (isCindyAutoGroupModelId(id)) return;
  const modalities = isRecord(raw.modalities) ? raw.modalities : null;
  const inputModalities = nonEmptyLowerStrings(modalities?.input);
  if (inputModalities && !inputModalities.includes("text")) {
    recordBareModelTemplate(state.bareTemplates, id, { kind: "unsupported" });
    return;
  }

  const rawMode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
  const mode = rawMode || "chat";
  if (mode && mode !== "chat" && mode !== "responses") {
    const nonChat = nonChatCatalogItem(id, mode);
    recordBareModelTemplate(state.bareTemplates, id, {
      kind: nonChat?.kind === "decision"
        ? "decision"
        : nonChat?.kind === "embedding"
          ? "embedding"
          : "unsupported"
    });
    if (raw.availability !== "requires_payment" && nonChat) {
      state.models.push(nonChat);
      onAdmitted?.(id);
    }
    return;
  }

  const rawOutputs = nonEmptyLowerStrings(modalities?.output);
  if (rawOutputs) {
    const isEmbeddingOutput = rawOutputs.every((m) => m === "embedding" || m === "embeddings");
    if (isEmbeddingOutput || !rawOutputs.includes("text")) {
      recordBareModelTemplate(state.bareTemplates, id, {
        kind: isEmbeddingOutput ? "embedding" : "unsupported"
      });
      if (raw.availability !== "requires_payment" && isEmbeddingOutput) {
        state.models.push(nonChatCatalogItem(id, "embedding")!);
        onAdmitted?.(id);
      }
      return;
    }
  }

  const hasImage = inputModalities ? inputModalities.includes("image") : true;

  const perAgent = isRecord(raw.perAgent) ? raw.perAgent : null;
  const pi = perAgent && isRecord(perAgent.pi) ? perAgent.pi : null;
  const explicitEfforts = Array.isArray(pi?.efforts)
    ? pi.efforts
    : Array.isArray(raw.efforts)
      ? raw.efforts
      : null;
  const explicitWireApi = extractCindyModelWireApi(raw) ?? (rawMode === "responses" ? "responses" : undefined);
  const wireApi = explicitWireApi ?? fallbackCindyModelApi(id);

  const hasChatEvidence =
    rawMode === "chat"
    || rawMode === "responses"
    || explicitWireApi !== undefined
    || (explicitEfforts !== null && explicitEfforts.length > 0)
    || (rawOutputs !== undefined && rawOutputs.includes("text"));

  if (raw.availability === "requires_payment") {
    // Only record a chat template for stubs with positive chat-specific
    // evidence (not `input: ["text"]` or empty `efforts: []`, which
    // embeddings also carry).
    if (hasChatEvidence) {
      recordBareModelTemplate(state.bareTemplates, id, {
        kind: "chat",
        ...(inputModalities ? { hasImage } : {}),
        ...(explicitEfforts ? { supportsReasoning: explicitEfforts.length > 0 } : {}),
        ...(explicitWireApi ? { wireApi: explicitWireApi } : {})
      });
    }
    return;
  }

  const input: ModelInputType[] = hasImage ? ["text", "image"] : ["text"];
  const supportsReasoning = (explicitEfforts?.length ?? 0) > 0;
  state.modelApis[id] = wireApi;
  if (hasChatEvidence) {
    recordBareModelTemplate(state.bareTemplates, id, {
      kind: "chat",
      ...(inputModalities ? { hasImage } : {}),
      supportsReasoning,
      ...(explicitWireApi ? { wireApi: explicitWireApi } : {})
    });
  }

  const contextWindowTokens = parseCindyContextWindow(raw);
  const protocol = cindyProtocolForWireApi(wireApi) ?? fallbackCindyModelProtocol(id);
  state.models.push({
    id,
    input,
    supportsReasoning,
    protocol,
    declared: {
      ...(inputModalities ? { image: hasImage } : {}),
      reasoning: supportsReasoning
    },
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
  });
  onAdmitted?.(id);
}

/** Lists models available to the signed-in Cindy account by merging
 *  control-plane `/api/model-access/models` (platform models),
 *  `/api/model-access/byok/providers` (enterprise BYOK models with authoritative
 *  wire protocols and provider mappings), and gateway-only non-BYOK entries from
 *  `/v1/models` (`evaluation` decision, `embedding`, and gateway-only chat). */
export async function fetchCindyModels(
  providerName: string,
  opts: { httpClient?: HttpClient; authStore?: CindyAuthStoreSource; signal?: AbortSignal } = {}
): Promise<CindyModelsResult> {
  const source = opts.authStore ?? resolveDataDir();
  const httpClient = opts.httpClient ?? globalHttpClient;
  const refreshGenState = acquireRefreshGenState(providerName, source);
  const refreshGen = ++refreshGenState.next;
  try {
    const { status, ok, body, profile } = await fetchCindyModelAccessJson(providerName, MODELS_SYNC_PATH, {
      source,
      httpClient,
      headers: { "x-cindy-model-capabilities": MODEL_CAPABILITIES_HEADER },
      signal: opts.signal
    });
    if (status === 401) {
      throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
    }
    if (!ok) {
      throw new Error(`Cindy model listing failed (HTTP ${status}).`);
    }
    if (!isRecord(body) || !Array.isArray(body.models)) {
      throw new Error("Cindy model listing returned an invalid response.");
    }

    const models: ProviderModelCatalogItem[] = [];
    const modelApis: Record<string, LlmApi> = {};
    const seen = new Set<string>();
    const bareTemplates = new Map<string, BareModelTemplate>();
    const catalogState = { seen, models, modelApis, bareTemplates };

    for (const raw of body.models) {
      ingestControlPlaneModelEntry(raw, catalogState);
    }

    const accountTier = typeof body.accountTier === "string" && body.accountTier.trim()
      ? body.accountTier.trim()
      : undefined;
    const signInKey = cindySignInKey(profile);

    const commitControlPlane = (
      byokAuthoritative: boolean,
      byokModelProviders: Record<string, string>,
      activeByokProviders: ReadonlyMap<string, number | undefined>
    ): boolean => {
      opts.signal?.throwIfAborted();
      const beforeSave = getCindyAuthProfile(providerName, source);
      if (!beforeSave || !sameCindySignIn(profile, beforeSave)) {
        throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
      }
      const excludedGatewayIds = new Set<string>();
      const preservedByokApis: Record<string, LlmApi> = {};
      if (beforeSave.byokModelProviders) {
        for (const id of Object.keys(beforeSave.byokModelProviders)) {
          if (!seen.has(id) && !isCindyAutoGroupModelId(id)) {
            excludedGatewayIds.add(id);
            if (!byokAuthoritative) {
              const api = beforeSave.modelApis?.[id];
              if (api) preservedByokApis[id] = api;
            }
          }
        }
      }
      const cpSnapshot: ControlPlaneSnapshot = {
        gen: refreshGen,
        seen: new Set(seen),
        models: [...models],
        modelApis: { ...modelApis },
        excludedGatewayIds,
        preservedByokApis,
        bareTemplates: cloneBareTemplates(bareTemplates),
        byokAuthoritative,
        byokModelProviders: byokAuthoritative
          ? { ...byokModelProviders }
          : { ...(beforeSave.byokModelProviders ?? {}) },
        accountTier
      };

      syncRefreshStateSignIn(refreshGenState, signInKey);
      if (refreshGenState.controlPlane && refreshGen < refreshGenState.controlPlane.gen) {
        return false;
      }
      refreshGenState.controlPlane = cpSnapshot;
      const controlPlaneAndPreservedApis: Record<string, LlmApi> = { ...preservedByokApis, ...cpSnapshot.modelApis };
      const preservedGatewayItems: ProviderModelCatalogItem[] = [];
      const preservedGatewayEntries = new Map<string, GatewayRawEntry>();
      const prevCommitted = refreshGenState.committedCatalog;
      const prevGatewayBareTemplates = prevCommitted?.gatewayBareTemplates ?? new Map<string, BareModelTemplate>();
      if (prevCommitted && prevCommitted.gatewayEntries.size > 0) {
        for (const [id, entry] of prevCommitted.gatewayEntries) {
          if (
            cpSnapshot.seen.has(id)
            || excludedGatewayIds.has(id)
            || entry.requiresPayment
            || isCindyByokModelId(id)
            || isCindyAutoGroupModelId(id)
          ) {
            continue;
          }
          const mode = typeof entry.raw.mode === "string" ? entry.raw.mode.trim().toLowerCase() : "";
          const parsed = parseGatewayModel(entry.raw, id, mode, cpSnapshot.bareTemplates, prevGatewayBareTemplates);
          if (!parsed) continue;
          let resolvedItem = parsed.item;
          if (parsed.wireApi) {
            const cpTemplate = cpSnapshot.bareTemplates.get(bareModelName(id));
            const hasCpWireDecision =
              cpTemplate?.kind === "chat" && cpTemplate.wireApi !== undefined;
            const existingApi = beforeSave.modelApis?.[id];
            const finalApi = hasCpWireDecision ? parsed.wireApi : (existingApi ?? parsed.wireApi);
            controlPlaneAndPreservedApis[id] = finalApi;
            const resolvedProtocol = cindyProtocolForWireApi(finalApi);
            if (!resolvedItem.kind && resolvedProtocol && resolvedProtocol !== resolvedItem.protocol) {
              resolvedItem = { ...resolvedItem, protocol: resolvedProtocol };
            }
          }
          preservedGatewayItems.push(resolvedItem);
          preservedGatewayEntries.set(id, entry);
        }
      }
      if (beforeSave.modelApis) {
        const previousByokIds = beforeSave.byokModelProviders ?? {};
        for (const [id, api] of Object.entries(beforeSave.modelApis)) {
          if (
            !cpSnapshot.seen.has(id)
            && !(id in controlPlaneAndPreservedApis)
            && !prevCommitted?.gatewayEntries.has(id)
            && !isCindyAutoGroupModelId(id)
            && !(byokAuthoritative && (id in previousByokIds || isCindyByokModelId(id)))
          ) {
            controlPlaneAndPreservedApis[id] = api;
          }
        }
      }
      const apisChanged = effectiveCindyApisChanged(
        beforeSave.modelApis,
        controlPlaneAndPreservedApis
      );
      const byokProviderRevisions: Record<string, number> = {};
      if (byokAuthoritative) {
        for (const [providerId, rev] of activeByokProviders) {
          if (rev !== undefined) byokProviderRevisions[providerId] = rev;
        }
      }
      const prunedByokCredentials = byokAuthoritative
        ? pruneCindyByokCredentials(beforeSave.byokCredentials, activeByokProviders)
        : undefined;
      updateCindyAuthProfileChecked(
        providerName,
        {
          modelApis: controlPlaneAndPreservedApis,
          ...(byokAuthoritative
            ? { byokModelProviders: cpSnapshot.byokModelProviders, byokProviderRevisions }
            : {}),
          ...(prunedByokCredentials !== undefined ? { byokCredentials: prunedByokCredentials } : {}),
          ...(accountTier ? { accountTier } : {})
        },
        profile,
        source
      );
      refreshGenState.committedCatalog = {
        controlPlaneGen: cpSnapshot.gen,
        models: [...cpSnapshot.models, ...preservedGatewayItems],
        gatewayEntries: preservedGatewayEntries,
        gatewayBareTemplates: prevGatewayBareTemplates,
        ...(accountTier ? { accountTier } : {})
      };
      return apisChanged;
    };

    // Persist validated platform wire APIs + accountTier immediately before
    // awaiting optional BYOK discovery or gateway `/v1/models` supplementation,
    // so a post-login timeout during a slow BYOK/gateway call keeps platform
    // mappings intact. For personal accounts, this also clears any stale BYOK state.
    let controlPlaneApisChanged = commitControlPlane(
      profile.membership.kind !== "org",
      {},
      new Map<string, number | undefined>()
    );

    // For enterprise accounts, fetch authorized BYOK providers and models from
    // Cindy's BYOK directory. Soft-degrade on errors so platform models still
    // load if BYOK is unavailable or transiently failing.
    if (profile.membership.kind === "org") {
      const byokSignal = opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(GATEWAY_MODELS_TIMEOUT_MS)])
        : AbortSignal.timeout(GATEWAY_MODELS_TIMEOUT_MS);
      let rawByokProviders: unknown[] | null = null;
      try {
        const byokRes = await fetchCindyByokProvidersRaw(providerName, {
          source,
          httpClient,
          signal: byokSignal
        });
        if (!sameCindySignIn(profile, byokRes.profile)) {
          throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
        }
        if (byokRes.ok && isRecord(byokRes.body) && Array.isArray(byokRes.body.providers)) {
          rawByokProviders = byokRes.body.providers;
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (err instanceof Error && err.message === CINDY_AUTH_MESSAGES.changedDuringRefresh) {
          throw err;
        }
      }
      if (rawByokProviders !== null) {
        const byokModelProviders: Record<string, string> = {};
        const activeByokProviders = new Map<string, number | undefined>();
        for (const provider of rawByokProviders) {
          if (
            !isRecord(provider)
            || typeof provider.id !== "string"
            || !provider.id.trim()
            || !Array.isArray(provider.models)
          ) {
            continue;
          }
          const byokProviderId = provider.id.trim();
          const connectionRevision =
            typeof provider.connectionRevision === "number" && Number.isFinite(provider.connectionRevision)
              ? provider.connectionRevision
              : undefined;
          if (isCindyByokProviderUpstreamLocked(provider)) {
            for (const raw of provider.models) {
              if (isRecord(raw) && typeof raw.id === "string" && raw.id.trim()) {
                seen.add(raw.id.trim());
              }
            }
            continue;
          }
          for (const raw of provider.models) {
            ingestControlPlaneModelEntry(raw, catalogState, (admittedId) => {
              byokModelProviders[admittedId] = byokProviderId;
              activeByokProviders.set(byokProviderId, connectionRevision);
            });
          }
        }
        if (commitControlPlane(true, byokModelProviders, activeByokProviders)) {
          controlPlaneApisChanged = true;
        }
      }
    }

    const cpSnapshot = refreshGenState.controlPlane!;

    // Supplement non-BYOK gateway-only models (`evaluation`, `embedding`, and
    // gateway-only chat/responses) exposed by `/v1/models` but omitted from
    // control-plane `/api/model-access/models`. Soft-degrade on gateway
    // failures so control-plane listing still succeeds.
    const gatewayFetch = createCindyGatewayFetch({
      providerName,
      baseFetch: httpClient.fetch,
      authStore: source
    });
    const gatewaySignal = opts.signal
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(GATEWAY_MODELS_TIMEOUT_MS)])
      : AbortSignal.timeout(GATEWAY_MODELS_TIMEOUT_MS);
    let gatewayEntries: Map<string, GatewayRawEntry> | null = null;
    try {
      const res = await gatewayFetch(`${CINDY_PLACEHOLDER_ORIGIN}${GATEWAY_MODELS_PATH}`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: gatewaySignal
      });
      if (res.ok) {
        const gatewayBody = await res.json().catch(() => null);
        if (isRecord(gatewayBody) && Array.isArray(gatewayBody.data)) {
          gatewayEntries = collectGatewayEntries(gatewayBody.data);
        }
      } else {
        await res.body?.cancel().catch(() => {});
      }
    } catch (err) {
      if (opts.signal?.aborted) throw err;
    }

    // Re-verify active sign-in on every return path (including gateway soft
    // degradation) so a mid-flight logout or account switch never returns the
    // previous account's models or persists stale wire APIs.
    opts.signal?.throwIfAborted();
    const latest = getCindyAuthProfile(providerName, source);
    if (!latest || !sameCindySignIn(profile, latest)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
    syncRefreshStateSignIn(refreshGenState, signInKey);
    const activeControlPlane = refreshGenState.controlPlane ?? cpSnapshot;

    let gatewayApisChanged = false;
    if (gatewayEntries !== null) {
      if (!refreshGenState.gateway || refreshGen >= refreshGenState.gateway.gen) {
        refreshGenState.gateway = { gen: refreshGen, entries: gatewayEntries };
        const assembled = assembleCindyCatalog(activeControlPlane, refreshGenState.gateway);
        gatewayApisChanged = effectiveCindyApisChanged(latest.modelApis, assembled.modelApis);
        updateCindyAuthProfileChecked(
          providerName,
          { modelApis: assembled.modelApis },
          profile,
          source
        );
        refreshGenState.committedCatalog = {
          controlPlaneGen: activeControlPlane.gen,
          models: assembled.models,
          gatewayEntries: assembled.gatewayEntries,
          gatewayBareTemplates: assembled.gatewayBareTemplates,
          ...(activeControlPlane.accountTier ? { accountTier: activeControlPlane.accountTier } : {})
        };
        return {
          models: assembled.models,
          ...(activeControlPlane.accountTier ? { accountTier: activeControlPlane.accountTier } : {}),
          modelApisChanged: controlPlaneApisChanged || gatewayApisChanged
        };
      }
      // A newer gateway snapshot already committed: return the last committed
      // catalog whose wire APIs are actually persisted so superseded responses
      // never expose removed/payment-gated models or mismatched protocols.
      const committed = refreshGenState.committedCatalog;
      return {
        models: committed ? [...committed.models] : [...activeControlPlane.models],
        ...((committed?.accountTier ?? activeControlPlane.accountTier)
          ? { accountTier: committed?.accountTier ?? activeControlPlane.accountTier }
          : {}),
        modelApisChanged: controlPlaneApisChanged
      };
    }

    // If an overlapping refresh already committed gateway models against this
    // active control-plane snapshot (in either start order), return that
    // committed catalog so callers (such as SettingsService's 1-hour cache)
    // never overwrite a complete catalog with a degraded partial one.
    if (
      refreshGenState.committedCatalog
      && (
        refreshGenState.committedCatalog.controlPlaneGen === activeControlPlane.gen
        || (refreshGenState.gateway && refreshGen < refreshGenState.gateway.gen)
      )
    ) {
      return {
        models: [...refreshGenState.committedCatalog.models],
        ...(refreshGenState.committedCatalog.accountTier
          ? { accountTier: refreshGenState.committedCatalog.accountTier }
          : {}),
        modelApisChanged: controlPlaneApisChanged
      };
    }

    return {
      models: [...activeControlPlane.models],
      ...(activeControlPlane.accountTier ? { accountTier: activeControlPlane.accountTier } : {}),
      modelApisChanged: controlPlaneApisChanged
    };
  } finally {
    releaseRefreshGenState(providerName, source, refreshGenState);
  }
}

function parsePersonalBalance(body: unknown, accountTier?: string): CindyBalanceDto | null {
  if (!isRecord(body)) return null;
  if (
    typeof body.available !== "string" ||
    typeof body.planCredits !== "string" ||
    typeof body.purchasedCredits !== "string" ||
    typeof body.promotionalCredits !== "string"
  ) {
    return null;
  }
  return {
    kind: "personal",
    available: body.available,
    planCredits: body.planCredits,
    purchasedCredits: body.purchasedCredits,
    promotionalCredits: body.promotionalCredits,
    ...(accountTier ? { accountTier } : {}),
    observedAt: typeof body.observedAt === "string" ? body.observedAt : new Date().toISOString()
  };
}

function parseOrgQuota(body: unknown, orgName?: string): CindyBalanceDto | null {
  if (!isRecord(body)) return null;
  if (
    typeof body.spend !== "number" || !Number.isFinite(body.spend) || body.spend < 0 ||
    (body.maxBudget !== null && (typeof body.maxBudget !== "number" || !Number.isFinite(body.maxBudget) || body.maxBudget <= 0)) ||
    (body.currency !== "CNY" && body.currency !== "USD")
  ) {
    return null;
  }
  const dailyLimitEnabled = body.dailyLimitEnabled === true;
  const todaySpend = dailyLimitEnabled && typeof body.todaySpend === "number" && Number.isFinite(body.todaySpend) && body.todaySpend >= 0
    ? body.todaySpend
    : null;
  const budgetResetAt = typeof body.budgetResetAt === "string" ? body.budgetResetAt : null;
  return {
    kind: "org",
    unlimited: body.maxBudget === null,
    spend: body.spend,
    maxBudget: body.maxBudget,
    currency: body.currency,
    budgetResetAt,
    todaySpend,
    dailyLimitEnabled,
    ...(orgName ? { orgName } : {})
  };
}

const DEFAULT_BALANCE_RETRY_DELAY_MS = 500;

function isRetryableCindyBalanceStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isCindyAuthError(providerName: string, err: unknown): boolean {
  const msg = errorText(err);
  return (
    msg === CINDY_AUTH_MESSAGES.notSignedIn(providerName) ||
    msg === CINDY_AUTH_MESSAGES.signInAgain(providerName) ||
    msg === CINDY_AUTH_MESSAGES.changedDuringRefresh
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function fetchCindyBalanceOnce(
  providerName: string,
  initial: CindyAuthProfile,
  opts: { httpClient: HttpClient; source: CindyAuthStoreSource }
): Promise<{ balance: CindyBalanceDto; retryable: boolean }> {
  const { httpClient, source } = opts;
  const assertSameAccount = (profile: CindyAuthProfile) => {
    if (!sameCindySignIn(profile, initial)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
  };
  if (initial.membership.kind === "org") {
    const quota = await fetchCindyModelAccessJson(providerName, "/api/model-access/quota", { source, httpClient });
    assertSameAccount(quota.profile);
    if (quota.ok) {
      const parsed = parseOrgQuota(quota.body, quota.profile.membership.orgName);
      if (parsed) return { balance: parsed, retryable: false };
      return {
        balance: { kind: "unavailable", reason: `Quota unavailable (HTTP ${quota.status}).` },
        retryable: true
      };
    }
    if (quota.status === 401) {
      throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
    }
    // Some org plans expose credit balance instead of budget quota: fall back gracefully.
    if (quota.status === 404 || quota.status === 501) {
      const bal = await fetchCindyModelAccessJson(providerName, "/api/model-access/balance", { source, httpClient });
      assertSameAccount(bal.profile);
      if (bal.ok) {
        const parsed = parsePersonalBalance(bal.body, bal.profile.accountTier);
        if (parsed) return { balance: parsed, retryable: false };
      } else if (bal.status === 401) {
        throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
      } else if (isRetryableCindyBalanceStatus(bal.status)) {
        return {
          balance: { kind: "unavailable", reason: `Balance unavailable (HTTP ${bal.status}).` },
          retryable: true
        };
      }
      return {
        balance: { kind: "unavailable", reason: `Quota unavailable (HTTP ${quota.status}).` },
        retryable: false
      };
    }
    return {
      balance: { kind: "unavailable", reason: `Quota unavailable (HTTP ${quota.status}).` },
      retryable: isRetryableCindyBalanceStatus(quota.status)
    };
  }

  const bal = await fetchCindyModelAccessJson(providerName, "/api/model-access/balance", { source, httpClient });
  assertSameAccount(bal.profile);
  if (bal.status === 401) {
    throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
  }
  if (bal.status === 404 || bal.status === 501) {
    return {
      balance: { kind: "unavailable", reason: "Balance is not provisioned for this account." },
      retryable: false
    };
  }
  if (!bal.ok) {
    return {
      balance: { kind: "unavailable", reason: `Balance unavailable (HTTP ${bal.status}).` },
      retryable: isRetryableCindyBalanceStatus(bal.status)
    };
  }
  const parsed = parsePersonalBalance(bal.body, bal.profile.accountTier);
  if (parsed) return { balance: parsed, retryable: false };
  return {
    balance: { kind: "unavailable", reason: "Balance response could not be parsed." },
    retryable: true
  };
}

/** Reads the signed-in Cindy account's live credit balance (personal) or
 *  spending quota (enterprise/org), retrying once on transient failures. */
export async function fetchCindyBalance(
  providerName: string,
  opts: { httpClient?: HttpClient; authStore?: CindyAuthStoreSource; retryDelayMs?: number } = {}
): Promise<CindyBalanceDto> {
  const source = opts.authStore ?? resolveDataDir();
  const httpClient = opts.httpClient ?? globalHttpClient;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_BALANCE_RETRY_DELAY_MS;

  const initial = await resolveCindyAccess(providerName, source, { httpClient });
  const assertStillSameSignIn = () => {
    const current = getCindyAuthProfile(providerName, source);
    if (!current || !sameCindySignIn(current, initial)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) assertStillSameSignIn();
    try {
      const { balance, retryable } = await fetchCindyBalanceOnce(providerName, initial, {
        httpClient,
        source
      });
      assertStillSameSignIn();
      if (!retryable || attempt === 1) return balance;
    } catch (err) {
      if (attempt === 1 || isCindyAuthError(providerName, err)) throw err;
    }
    await sleep(retryDelayMs);
  }
  /* c8 ignore next */
  return { kind: "unavailable", reason: "Balance unavailable." };
}
