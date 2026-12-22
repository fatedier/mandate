import { toolReviewAvailable } from "../../config/model-resolution.js";
import { getCodexAuthStatus, type CodexAuthStorage } from "../codex/codex-auth-store.js";
import { getCindyAuthStatus, type CindyAuthStorage } from "../cindy/cindy-auth-store.js";
import { loadConfig, type AgentRoute, type Config, type JsonObject } from "../../config.js";
import type { JsonStore } from "../../platform/storage/json-store.js";
import type {
  ProviderSettings,
  ProviderType,
  SettingsConfigPayload,
  VoiceProviderType
} from "../../../shared/settings.js";
import {
  cindyProtocolForWireApi,
  fallbackCindyModelProtocol,
  orderedProviderEntries,
  providerBilling,
  providerSupportsOrganizationId,
  sanitizeProviderProxy
} from "../../../shared/settings.js";
import { cindyModelApi } from "../../config/cindy-model-apis.js";
import { hasExplicitAgentSelection } from "../../config/model-resolution.js";
import { isRecord } from "../../../shared/guards.js";
import { webSearchSettings } from "../web/web-search-settings.js";
import { notificationsSettings } from "../notifications/notifications-settings.js";
import { flatFromFile } from "../../config/file-layout.js";
import type { AppSettingsStore } from "./app-settings-store.js";

interface SettingsPayloadDeps {
  config?: Config;
  configStore?: JsonStore<JsonObject>;
  appSettingsStore?: Pick<AppSettingsStore, "getSection">;
  codexAuthStore?: CodexAuthStorage;
  cindyAuthStore?: CindyAuthStorage;
}

export function buildSettingsConfigPayload(
  restartRequired: boolean,
  deps: SettingsPayloadDeps = {}
): SettingsConfigPayload {
  const config =
    deps.config ?? (deps.configStore ? loadConfig(undefined, deps.configStore) : loadConfig());
  // Which routes and persisted settings the store sets, in flat keys (file-layout.ts).
  // SQLite app_settings takes precedence over config.json once present.
  const dbAgent = deps.appSettingsStore?.getSection("agent") ?? null;
  const rawConfig = !dbAgent ? flatFromFile(deps.configStore?.read() ?? {}) : {};
  const rawAgent = dbAgent ?? (isRecord(rawConfig.agent) ? rawConfig.agent : {});
  const modelOverrides = agentModelOverrides(config, rawAgent);
  const orderedProviders = orderedProviderEntries(config.models.providers, config.models.providerOrder);
  const providerOrder = orderedProviders.map(([provider]) => provider);
  const providers: Record<string, ProviderSettings> = Object.fromEntries(
    orderedProviders.map(([provider, cfg]) => {
      const auth =
        cfg.type === "codex"
          ? getCodexAuthStatus(provider, deps.codexAuthStore ?? undefined)
          : null;
      const cindyAuth =
        cfg.type === "cindy"
          ? getCindyAuthStatus(provider, deps.cindyAuthStore ?? undefined)
          : null;
      const models = cfg.type === "cindy"
        ? cfg.models.map((model) =>
            model.kind || model.protocol
              ? model
              : {
                  ...model,
                  protocol:
                    cindyProtocolForWireApi(cindyModelApi(provider, model.id))
                    ?? fallbackCindyModelProtocol(model.id)
                }
          )
        : cfg.models;
      const providerPayload: ProviderSettings = {
        name: cfg.name ?? provider,
        type: cfg.type as ProviderType,
        baseURL: cfg.baseURL,
        billing: providerBilling(cfg),
        models,
        apiKeyConfigured: cfg.type === "codex"
          ? (auth?.configured ?? false)
          : cfg.type === "cindy"
            ? (cindyAuth?.configured ?? false)
            : cfg.type === "acp"
              ? Boolean(cfg.acp?.command)
              : Boolean(cfg.apiKey)
      };
      if (cfg.type !== "acp") {
        const sanitized = sanitizeProviderProxy(cfg.proxy);
        if (sanitized.proxy) providerPayload.proxy = sanitized.proxy;
        if (sanitized.proxyAuthConfigured) providerPayload.proxyAuthConfigured = true;
      }
      if (cfg.type === "codex") {
        providerPayload.serviceTier = cfg.serviceTier ?? "";
        providerPayload.auth = auth ?? undefined;
      }
      if (cfg.type === "cindy") {
        providerPayload.cindyAuth = cindyAuth ?? undefined;
      }
      if (providerSupportsOrganizationId(cfg.type)) {
        providerPayload.organizationId = cfg.organizationId ?? "";
      }
      if (cfg.type === "acp" && cfg.acp) {
        providerPayload.acp = cfg.acp;
        if (cfg.acp.preset === "codex") {
          providerPayload.serviceTier = cfg.serviceTier ?? "";
        }
      }
      if (typeof cfg.quotaPauseBelowPercent === "number") {
        providerPayload.quotaPauseBelowPercent = cfg.quotaPauseBelowPercent;
      }
      return [provider, providerPayload];
    })
  );
  return {
    restartRequired,
    server: {
      host: config.host,
      port: config.port
    },
    models: {
      default: {
        model: config.models.default.model,
        reasoningEffort: config.models.default.reasoningEffort,
        ...(config.models.default.serviceTier ? { serviceTier: config.models.default.serviceTier } : {}),
        modelFallbacks: config.models.default.modelFallbacks
      },
      providers,
      providerOrder,
      prices: { autoUpdate: config.models.prices.autoUpdate }
    },
    agent: {
      preferences: config.agent.preferences,
      managerModel: config.agent.managerModel,
      managerModelFallbacks: config.agent.managerModelFallbacks,
      workerModel: config.agent.workerModel,
      workerModelFallbacks: config.agent.workerModelFallbacks,
      personalModel: config.agent.personalModel,
      personalModelFallbacks: config.agent.personalModelFallbacks,
      voiceAssistantModel: config.agent.voiceAssistantModel,
      voiceAssistantModelFallbacks: config.agent.voiceAssistantModelFallbacks,
      dreamModel: config.agent.dreamModel,
      dreamModelFallbacks: config.agent.dreamModelFallbacks,
      fastModel: config.agent.fastModel,
      fastModelFallbacks: config.agent.fastModelFallbacks,
      decisionModel: config.agent.decisionModel,
      judgementLlmModel: config.agent.judgementLlmModel,
      judgementLlmModelFallbacks: config.agent.judgementLlmModelFallbacks,
      judgementLlmFollowFast: config.agent.judgementLlmFollowFast,
      // On only while it can run: what the next save will keep.
      toolReviewEnabled: config.agent.toolReviewEnabled && toolReviewAvailable(config),
      toolReviewRules: config.agent.toolReviewRules,
      modelOverrides,
      compressionThresholdTokens: config.agent.compressionThresholdTokens,
      idleCompactionEnabled: config.agent.idleCompactionEnabled,
      idleCompactionMinTokens: config.agent.idleCompactionMinTokens,
      personalAgentName: config.agent.personalAgentName
    },
    memory: {
      embedding: {
        model: config.memory.embedding.model
      },
      dream: {
        enabled: config.memory.dream.enabled
      }
    },
    voice: (() => {
      const sanitizedProxy = sanitizeProviderProxy(config.voice.proxy);
      const openAiProfile = config.voice.profiles.openai;
      const qwenProfile = config.voice.profiles.qwen;
      const sanitizedOpenAiProxy = sanitizeProviderProxy(openAiProfile.proxy);
      const sanitizedQwenProxy = sanitizeProviderProxy(qwenProfile.proxy);
      return {
        provider: config.voice.provider,
        providerName: config.voice.providerName,
        providerType: config.voice.providerType as VoiceProviderType,
        endpoint: config.voice.endpoint,
        region: config.voice.region,
        workspaceId: config.voice.workspaceId,
        model: config.voice.model,
        voice: config.voice.voice,
        language: config.voice.language,
        baseURL: config.voice.baseURL,
        deployment: config.voice.deployment,
        ...(sanitizedProxy.proxy ? { proxy: sanitizedProxy.proxy } : {}),
        ...(sanitizedProxy.proxyAuthConfigured ? { proxyAuthConfigured: true } : {}),
        delegationMode: config.voice.delegationMode,
        delegationModel: config.voice.delegationModel,
        delegationReasoningEffort: config.voice.delegationReasoningEffort,
        delegationWebSearch: config.voice.delegationWebSearch,
        maxSessionMs: config.voice.maxSessionMs,
        apiKeyConfigured: Boolean(config.voice.apiKey),
        profiles: {
          openai: {
            endpoint: openAiProfile.endpoint,
            model: openAiProfile.model,
            voice: openAiProfile.voice,
            baseURL: openAiProfile.baseURL,
            deployment: openAiProfile.deployment,
            ...(sanitizedOpenAiProxy.proxy ? { proxy: sanitizedOpenAiProxy.proxy } : {}),
            ...(sanitizedOpenAiProxy.proxyAuthConfigured ? { proxyAuthConfigured: true } : {}),
            delegationMode: openAiProfile.delegationMode,
            delegationModel: openAiProfile.delegationModel,
            delegationReasoningEffort: openAiProfile.delegationReasoningEffort,
            delegationWebSearch: openAiProfile.delegationWebSearch,
            apiKeyConfigured: Boolean(openAiProfile.apiKey)
          },
          qwen: {
            region: qwenProfile.region,
            workspaceId: qwenProfile.workspaceId,
            baseURL: qwenProfile.baseURL,
            model: qwenProfile.model,
            voice: qwenProfile.voice,
            ...(sanitizedQwenProxy.proxy ? { proxy: sanitizedQwenProxy.proxy } : {}),
            ...(sanitizedQwenProxy.proxyAuthConfigured ? { proxyAuthConfigured: true } : {}),
            delegationMode: qwenProfile.delegationMode,
            delegationModel: qwenProfile.delegationModel,
            delegationWebSearch: qwenProfile.delegationWebSearch,
            apiKeyConfigured: Boolean(qwenProfile.apiKey)
          }
        }
      };
    })(),
    webSearch: webSearchSettings(config),
    notifications: notificationsSettings(config),
    retention: {
      chatMaxTableBytes: config.retention.chatMaxTableBytes,
      chatToolResultHeadChars: config.retention.chatToolResultHeadChars
    },
    schedules: {
      enabled: config.schedules.enabled
    },
    skills: {
      extraDirs: config.skills.extraDirs
    }
  };
}

/** Whether each route has a model chain of its own: the file sets one, or its
 *  chain differs from the default's. The subagent route's is what the router
 *  reads, whether the file sets it. */
function agentModelOverrides(config: Config, rawAgent: JsonObject) {
  const defaultSelection = {
    model: config.models.default.model,
    reasoningEffort: config.models.default.reasoningEffort,
    serviceTier: config.models.default.serviceTier
  };
  const defaultFallbacks = config.models.default.modelFallbacks;
  const own = (route: AgentRoute) =>
    hasExplicitAgentSelection(rawAgent, `${route}Model`) ||
    hasExplicitAgentSelection(rawAgent, `${route}ModelFallbacks`) ||
    !sameSelection(config.agent[`${route}Model` as const], defaultSelection) ||
    !sameSelectionList(config.agent[`${route}ModelFallbacks` as const], defaultFallbacks);
  return {
    manager: own("manager"),
    worker: own("worker"),
    personal: own("personal"),
    // Voice assistant is native-only and filters out ACP models from models.default,
    // so its override flag is read from the file rather than comparing against default.
    voiceAssistant: config.agent.voiceAssistantRouteSet,
    dream: own("dream"),
    fast: config.agent.fastRouteSet
  };
}

type StepSettings = { model: string; reasoningEffort: string; serviceTier?: string };

function sameSelection(a: StepSettings, b: StepSettings) {
  return a.model === b.model && a.reasoningEffort === b.reasoningEffort && (a.serviceTier ?? "") === (b.serviceTier ?? "");
}

function sameSelectionList(a: StepSettings[], b: StepSettings[]) {
  return a.length === b.length && a.every((item, index) => sameSelection(item, b[index]!));
}
