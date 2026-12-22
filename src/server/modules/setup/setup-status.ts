import type { AcpPresetCliAvailability, SetupStatusResponse } from "../../../shared/api-contracts.js";
import type { Config } from "../../config.js";

interface BuildSetupStatusOptions {
  config: Config;
  configFileExists?: boolean;
  projectCount: number;
  tmuxAvailable: boolean;
  tmuxError?: string | null;
  codexAuthenticated?: (providerName: string) => boolean;
  cindyAuthenticated?: (providerName: string) => boolean;
  acpClis?: AcpPresetCliAvailability;
}

export function buildSetupStatus({
  config,
  configFileExists = true,
  projectCount,
  tmuxAvailable,
  tmuxError = null,
  codexAuthenticated = () => false,
  cindyAuthenticated = () => false,
  acpClis
}: BuildSetupStatusOptions): SetupStatusResponse {
  const defaultModelReady = modelRefReady(config, config.models.default.model, codexAuthenticated, cindyAuthenticated);
  const managerModelReady = resolvedModelReady(config.agent.manager, codexAuthenticated, cindyAuthenticated);
  const workerModelReady = resolvedModelReady(config.agent.worker, codexAuthenticated, cindyAuthenticated);
  const personalExplicit = Boolean(config.agent.personal.providerName || config.agent.personal.model);
  const personalModelReady = personalExplicit
    ? resolvedModelReady(config.agent.personal, codexAuthenticated, cindyAuthenticated)
    : defaultModelReady;

  // When a default model is configured, default + personal + manager + worker
  // must all be ready. When default is left blank (for example an ACP-only
  // personal route), a ready Personal agent route satisfies setup.
  const hasDefaultModel = Boolean(config.models.default.model.trim());
  const modelsReady =
    Object.keys(config.models.providers).length > 0 &&
    (hasDefaultModel
      ? defaultModelReady && personalModelReady && managerModelReady && workerModelReady
      : personalExplicit && personalModelReady);

  return {
    ok: true,
    firstRun: !configFileExists,
    ready: modelsReady && tmuxAvailable && projectCount > 0,
    models: {
      providerCount: Object.keys(config.models.providers).length,
      defaultModel: config.models.default.model,
      defaultModelReady,
      managerModelReady,
      workerModelReady,
      ready: modelsReady
    },
    terminal: {
      error: tmuxError,
      ready: tmuxAvailable
    },
    projects: {
      count: projectCount,
      ready: projectCount > 0
    },
    agent: {
      preferencesReady: Boolean(config.agent.preferences.trim())
    },
    ...(acpClis ? { acpClis } : {})
  };
}

function modelRefReady(
  config: Config,
  modelRef: string,
  codexAuthenticated: (providerName: string) => boolean,
  cindyAuthenticated: (providerName: string) => boolean
): boolean {
  const slash = modelRef.indexOf("/");
  if (slash <= 0) return false;
  const providerName = modelRef.slice(0, slash).trim();
  const model = modelRef.slice(slash + 1).trim();
  if (!providerName || !model) return false;
  const provider = config.models.providers[providerName];
  if (!provider) return false;
  if (provider.type === "codex") return codexAuthenticated(providerName);
  if (provider.type === "cindy") return cindyAuthenticated(providerName);
  if (provider.type === "acp") return Boolean(provider.acp?.command?.trim());
  return Boolean(provider.apiKey);
}

function resolvedModelReady(
  resolved: {
    providerName: string;
    model: string;
    providerType: string;
    apiKey: string;
    acp?: { command?: string };
  },
  codexAuthenticated: (providerName: string) => boolean,
  cindyAuthenticated: (providerName: string) => boolean
): boolean {
  if (!resolved.providerName || !resolved.model) return false;
  if (resolved.providerType === "codex") return codexAuthenticated(resolved.providerName);
  if (resolved.providerType === "cindy") return cindyAuthenticated(resolved.providerName);
  if (resolved.providerType === "acp") return Boolean(resolved.acp?.command?.trim());
  return Boolean(resolved.apiKey);
}
