import {
  SETTINGS_NUMBER_LIMITS,
  type SettingsConfigResponse,
  type SettingsConfigUpdate
} from "@shared/settings";

type AgentsUnitForm = {
  preferences: string;
  compressionThresholdTokens: string;
  /** Idle compaction: on, and smallest context eligible for idle compaction. */
  idleCompactionEnabled: boolean;
  idleCompactionMinTokens: string;
  /** The tool-call review: on, and the user's rules for it. */
  toolReviewEnabled: boolean;
  toolReviewRules: string;
};
type WebAccessUnitForm = { host: string; port: string };
type BackgroundTasksUnitForm = { schedulesEnabled: boolean; dreamEnabled: boolean };

export function deriveAgentsUnit(config: SettingsConfigResponse): AgentsUnitForm {
  return {
    preferences: config.agent.preferences,
    compressionThresholdTokens: String(config.agent.compressionThresholdTokens),
    idleCompactionEnabled: config.agent.idleCompactionEnabled,
    idleCompactionMinTokens: String(config.agent.idleCompactionMinTokens),
    toolReviewEnabled: config.agent.toolReviewEnabled,
    toolReviewRules: config.agent.toolReviewRules
  };
}

export function deriveWebAccessUnit(config: SettingsConfigResponse): WebAccessUnitForm {
  return {
    host: config.server.host,
    port: String(config.server.port)
  };
}

export function deriveBackgroundTasksUnit(config: SettingsConfigResponse): BackgroundTasksUnitForm {
  return {
    schedulesEnabled: config.schedules?.enabled ?? true,
    dreamEnabled: config.memory?.dream?.enabled ?? true
  };
}

export function buildBackgroundTasksPatch(form: BackgroundTasksUnitForm): SettingsConfigUpdate {
  return {
    schedules: {
      enabled: form.schedulesEnabled
    },
    memory: {
      dream: {
        enabled: form.dreamEnabled
      }
    }
  };
}

export function buildAgentsPatch(form: AgentsUnitForm): SettingsConfigUpdate {
  const minTokensError = idleMinTokensFieldError(form);
  const error = compressionThresholdError(form.compressionThresholdTokens) || minTokensError;
  if (error) throw new Error(error);
  return {
    agent: {
      preferences: form.preferences,
      compressionThresholdTokens: Number(tokenDigits(form.compressionThresholdTokens)),
      idleCompactionEnabled: form.idleCompactionEnabled,
      // Switched off, a hidden value it would refuse is not sent: the saved one stays.
      ...(idleMinTokensError(form.idleCompactionMinTokens) ? {} : { idleCompactionMinTokens: Number(tokenDigits(form.idleCompactionMinTokens)) }),
      toolReviewEnabled: form.toolReviewEnabled,
      toolReviewRules: form.toolReviewRules
    }
  };
}

/** Why the idle compaction min-tokens field is refused; nothing while switched
 *  off, when it is hidden. */
export function idleMinTokensFieldError(form: Pick<AgentsUnitForm, "idleCompactionEnabled" | "idleCompactionMinTokens">): string {
  if (!form.idleCompactionEnabled) return "";
  return idleMinTokensError(form.idleCompactionMinTokens);
}

/** Idle compaction's smallest context, in the threshold's words. */
export function idleMinTokensError(raw: string): string {
  const text = tokenDigits(raw);
  const tokens = Number(text);
  const { min } = SETTINGS_NUMBER_LIMITS.agent.idleCompactionMinTokens;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(tokens) || tokens < min) {
    return `Enter a whole number of at least ${min.toLocaleString("en-US")} tokens.`;
  }
  return "";
}

/** A token count as typed: the field shows "200,000", so it takes one back
 *  with its separators. */
export function tokenDigits(raw: string): string {
  return raw.trim().replace(/,/g, "");
}

export function compressionThresholdError(raw: string): string {
  const text = tokenDigits(raw);
  const tokens = Number(text);
  const { min } = SETTINGS_NUMBER_LIMITS.agent.compressionThresholdTokens;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(tokens) || tokens < min) {
    return `Enter a whole number of at least ${min.toLocaleString("en-US")} tokens.`;
  }
  return "";
}

export function buildWebAccessPatch(form: WebAccessUnitForm): SettingsConfigUpdate {
  return {
    server: {
      host: normalizeHost(form.host),
      port: normalizePort(form.port)
    }
  };
}

function normalizeHost(raw: string): string {
  const host = raw.trim();
  if (!host) throw new Error("Listen address is required.");
  return host;
}

function normalizePort(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const port = Number(trimmed);
  const limits = SETTINGS_NUMBER_LIMITS.server.port;
  if (!Number.isInteger(port) || port < limits.min || port > limits.max) {
    throw new Error(`Port must be an integer between ${limits.min} and ${limits.max}.`);
  }
  return port;
}
