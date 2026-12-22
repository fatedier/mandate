import type { ResolvedBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { inferQwenVoiceRegion, inferVoiceEndpointMode, type VoiceEndpointMode, type VoiceProviderType, type VoiceQwenRegion } from "../../../shared/settings.js";
import { OpenAiLiveProvider, type OpenAiLiveProviderDeps } from "./openai-live-provider.js";
import { QwenLiveProvider } from "./qwen-live-provider.js";
import type { VoiceFrontProvider } from "./voice-front.js";

export interface VoiceProviderFactoryConfig {
  provider?: VoiceProviderType | string;
  endpoint?: VoiceEndpointMode;
  region?: VoiceQwenRegion;
  workspaceId?: string;
  baseURL?: string;
  deployment?: string;
}

export interface VoiceProviderFactoryDeps {
  proxy?: ResolvedBunProxyOption;
  wsFactory?: OpenAiLiveProviderDeps["wsFactory"];
  handshakeTimeoutMs?: number;
  closeTimeoutMs?: number;
}

export function createVoiceLiveProvider(
  voiceCfg: VoiceProviderFactoryConfig,
  deps: VoiceProviderFactoryDeps = {}
): VoiceFrontProvider {
  const provider = voiceCfg.provider === "qwen" ? "qwen" : "openai";
  if (provider === "qwen") {
    return new QwenLiveProvider({
      region: inferQwenVoiceRegion(voiceCfg),
      workspaceId: voiceCfg.workspaceId?.trim() || undefined,
      baseURL: voiceCfg.baseURL?.trim() || undefined,
      ...(deps.proxy !== undefined ? { proxy: deps.proxy } : {}),
      ...(deps.wsFactory ? { wsFactory: deps.wsFactory } : {}),
      ...(deps.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: deps.handshakeTimeoutMs } : {}),
      ...(deps.closeTimeoutMs !== undefined ? { closeTimeoutMs: deps.closeTimeoutMs } : {})
    });
  }
  return new OpenAiLiveProvider({
    baseURL: voiceCfg.baseURL?.trim() || undefined,
    deployment: voiceCfg.deployment?.trim() || undefined,
    isAzure: inferVoiceEndpointMode(voiceCfg) === "azure",
    ...(deps.proxy !== undefined ? { proxy: deps.proxy } : {}),
    ...(deps.wsFactory ? { wsFactory: deps.wsFactory } : {}),
    ...(deps.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: deps.handshakeTimeoutMs } : {}),
    ...(deps.closeTimeoutMs !== undefined ? { closeTimeoutMs: deps.closeTimeoutMs } : {})
  });
}
