import type { MandateStore } from "../app/store.js";
import { providerDisplayName, type Config } from "../config.js";
import { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";

export function createAgentRuntimeLlmRecorders(input: {
  config: Config;
  store: MandateStore;
}) {
  const { config, store } = input;
  const recorderFor = (route: Config["agent"]["personal"], apiMode: string) => new AgentLlmCallRecorder({
    store,
    provider: route.provider,
    providerId: route.providerName,
    providerName: route.providerName,
    providerDisplayName: () => providerDisplayName(config, route.providerName),
    api: route.api,
    requestedServiceTier: route.serviceTier || undefined,
    providerType: route.providerType,
    model: route.model,
    baseURL: route.baseURL || "",
    apiMode
  });

  return {
    managerWakeRecorder: recorderFor(config.agent.manager, "streamText"),
    workerWakeRecorder: recorderFor(config.agent.worker, "streamText"),
    compressionManagerRecorder: recorderFor(config.agent.manager, "streamText"),
    compressionWorkerRecorder: recorderFor(config.agent.worker, "streamText"),
    personalWakeRecorder: recorderFor(config.agent.personal, "streamText"),
    voiceAssistantRecorder: recorderFor(config.agent.voiceAssistant, "streamText"),
    compressionPersonalRecorder: recorderFor(config.agent.personal, "streamText"),
    memoryExtractionRecorder: recorderFor(config.agent.extraction, "streamText"),
    subagentWakeRecorder: recorderFor(config.agent.subagent, "streamText"),
    compressionSubagentRecorder: recorderFor(config.agent.subagent, "streamText"),
    pageWakeRecorder: recorderFor(config.agent.page, "streamText"),
    compressionPageRecorder: recorderFor(config.agent.page, "streamText")
  };
}
