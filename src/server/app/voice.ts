import * as path from "node:path";
import type { Config } from "../config.js";
import type { AgentStore } from "../modules/agent/agent-store.js";
import { AgentSseEmitter } from "../modules/sse/sse-events.js";
import { saidAfterNotices, startSpokenUpdateSource } from "../modules/voice/spoken-updates.js";
import type { WaitingEntryDto } from "../../shared/api/thread-status.js";
import { personalAgentDir } from "../platform/fs/resources.js";
import { resolveBunProxyOption } from "../platform/http/proxy-bridge.js";
import { localTimeZone } from "../platform/time/agent-time.js";
import { newId } from "../platform/ids.js";
import type { AgentRuntime } from "../runtime/agent-runtime.js";
import { displayPersonalAgentName } from "../../shared/personal-agent-name.js";
import type { VoiceCallStore } from "../modules/voice/voice-call-store.js";
import { VoiceCallOrchestrator } from "../modules/voice/voice-call-orchestrator.js";
import { writeVoiceCallArchive } from "../modules/voice/voice-transcript-archive.js";
import { DEFAULT_OPENAI_LIVE_URL } from "../modules/voice/openai-live-provider.js";
import { createVoiceLiveProvider } from "../modules/voice/voice-provider-factory.js";
import { resolveQwenLiveWsUrl } from "../../shared/settings.js";
import { buildVoiceAssistantTools, buildVoiceResponsesToolSpecs } from "../modules/voice/voice-readonly-tools.js";
import {
  createVoiceAssistantStepCompleter,
  VoiceAssistantRunner
} from "../modules/voice/voice-assistant-runner.js";
import {
  buildVoiceAssistantPrompt,
  buildVoiceFrontPrompt,
  buildVoiceResponsesInstructions,
  formatVoiceDuration,
  voiceCallFallbackSummary,
  voiceCallSummaryMessage,
  voiceHandoffMessage
} from "../modules/voice/voice-texts.js";
import { collectVoicePreloadItems } from "../modules/voice/voice-session-messages.js";
import type { ModelPauses } from "../modules/llm/model-pauses.js";
import { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import type { LlmCallWriteStore } from "../modules/activity/llm-call-store.js";
import { isRecord } from "../../shared/guards.js";

const DEFAULT_VOICE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** Activation-scoped three-layer voice call factory. */
export function createVoiceCallFactory(input: {
  config: Config;
  runtime: AgentRuntime;
  agentStore: AgentStore;
  callStore: VoiceCallStore;
  sse: AgentSseEmitter;
  waiting: () => readonly WaitingEntryDto[];
  modelPauses?: ModelPauses;
  llmCallStore?: LlmCallWriteStore;
  archiveDir?: string;
  timeZone?: string;
  onCallCreated?: (call: VoiceCallOrchestrator) => void;
}) {
  const { config, runtime, agentStore, callStore, sse, waiting } = input;
  return ({ activationId }: { activationId: string | null }): VoiceCallOrchestrator => {
    const personalScope = runtime.scopes.personal;
    const thread = agentStore.getOrCreatePersonalThread();
    const agentName = displayPersonalAgentName(config.agent.personalAgentName);
    // Snapshot voice settings at call start so mid-call config edits never mix
    // a new provider's credentials with this call's active endpoint.
    const voiceCfg = { ...config.voice };
    const trackedWakeIds = new Set<string>();
    let orchestratorRef: VoiceCallOrchestrator | null = null;

    const assistantTools = buildVoiceAssistantTools({
      personalTools: personalScope.toolDefinitions,
      personalDispatcher: personalScope.wrappedDispatcher,
      onHandoff: ({ request, context }) => {
        const handoffId = newId("vho");
        const callId = orchestratorRef?.callId ?? "vcall_pending";
        const result = runtime.userMessageQueue.submitThreadUserMessage({
          threadId: thread.id,
          content: voiceHandoffMessage({ request, context }),
          source: "voice",
          clientRequestId: `voice-handoff-${handoffId}`,
          voiceHandoff: {
            callId,
            handoffId,
            request,
            ...(context ? { context } : {})
          }
        });
        if (result.wakeId) trackedWakeIds.add(result.wakeId);
        const status = result.queued ? "queued" : "started";
        orchestratorRef?.recordHandoff({ handoffId, request, status });
        return { handoffId, status };
      }
    });

    const assistantRunner = new VoiceAssistantRunner({
      systemPrompt: buildVoiceAssistantPrompt({ name: agentName, language: voiceCfg.language }),
      tools: assistantTools.tools,
      dispatcher: assistantTools.dispatcher,
      buildToolContext: (signal) => ({
        threadId: thread.id,
        wakeId: orchestratorRef?.callId ?? "voice_assistant",
        scope: personalScope.buildToolScope(thread.id),
        signal
      }),
      completeStep: createVoiceAssistantStepCompleter({
        getCandidates: () => runtime.voiceAssistantCandidates(),
        threadId: thread.id,
        pauses: input.modelPauses
      })
    });

    // Seed Layer 2 once at call start with compact Personal agent runtime context + auto-budgeted recent dialogue.
    const recentDialogue = collectVoicePreloadItems(agentStore, thread.id);
    const seedPromise = Promise.resolve(personalScope.buildRuntimeContext?.(thread.id) ?? null)
      .then((runtimeContext) => {
        assistantRunner.seed({ runtimeContext, recentDialogue });
        return runtimeContext;
      })
      .catch(() => {
        assistantRunner.seed({ runtimeContext: null, recentDialogue });
        return null;
      });

    const isTrackedHandoffWake = (wakeId: string): boolean => {
      if (trackedWakeIds.has(wakeId)) return true;
      const callId = orchestratorRef?.callId;
      if (!callId) return false;
      const personalId = agentStore.getOrCreatePersonalThread().id;
      if (agentStore.wakeConsumedVoiceHandoff(personalId, wakeId, callId)) {
        trackedWakeIds.add(wakeId);
        return true;
      }
      return false;
    };

    const spokenUpdates = startSpokenUpdateSource({
      sse,
      waiting,
      personalThreadId: () => agentStore.getOrCreatePersonalThread().id,
      saidAfter: (query) => saidAfterNotices(agentStore, agentStore.getOrCreatePersonalThread().id, query),
      announceAgentPauses: true,
      isTrackedHandoffWake,
      openAgentQuestions: () => agentStore.openQuestions(agentStore.getOrCreatePersonalThread().id),
      shouldAnnounceAgentPauses: () => {
        const latest = agentStore.getLatestWakeForThread(agentStore.getOrCreatePersonalThread().id);
        return Boolean(latest && isTrackedHandoffWake(latest.id));
      }
    });

    const voiceProxy = resolveBunProxyOption(voiceCfg.proxy);
    const liveProvider = createVoiceLiveProvider(voiceCfg, {
      ...(voiceProxy !== undefined ? { proxy: voiceProxy } : {})
    });
    const isQwen = voiceCfg.provider === "qwen";
    const isServerDelegation = voiceCfg.delegationMode === "responses" && Boolean(voiceCfg.delegationModel.trim());
    const frontPrompt = buildVoiceFrontPrompt({
      name: agentName,
      language: voiceCfg.language,
      delegationMode: isServerDelegation ? "responses" : "client",
      foregroundToolsMode: isQwen && isServerDelegation,
      webSearch: voiceCfg.delegationWebSearch
    });
    const serverToolSpecs = isServerDelegation
      ? buildVoiceResponsesToolSpecs(assistantTools.tools, { omitLocalWebSearch: voiceCfg.delegationWebSearch })
      : [];
    const MAX_SERVER_TOOL_OUTPUT_CHARS = 24_000;

    const orchestrator = new VoiceCallOrchestrator({
      activationId,
      personalThreadId: thread.id,
      agentStore,
      callStore,
      sse,
      archiveDir: input.archiveDir ?? path.join(personalAgentDir(), "voice-calls"),
      timeZone: input.timeZone ?? localTimeZone(),
      model: voiceCfg.model,
      voice: voiceCfg.voice,
      idleTimeoutMs: DEFAULT_VOICE_IDLE_TIMEOUT_MS,
      maxSessionMs: voiceCfg.maxSessionMs,
      delegationMode: isServerDelegation ? "responses" : "client",
      delegationModel: isServerDelegation ? voiceCfg.delegationModel.trim() : undefined,
      openFront: async (events, replayTurns, signal) => {
        const runtimeContext = isServerDelegation ? await seedPromise : null;
        return liveProvider.startSession(
          {
            providerName: voiceCfg.providerName,
            providerType: voiceCfg.providerType,
            apiKey: voiceCfg.apiKey,
            model: voiceCfg.model,
            voice: voiceCfg.voice,
            language: voiceCfg.language,
            systemPrompt: frontPrompt,
            delegation: isServerDelegation
              ? {
                  type: "responses",
                  model: voiceCfg.delegationModel.trim(),
                  instructions: buildVoiceResponsesInstructions({
                    name: agentName,
                    language: voiceCfg.language,
                    runtimeContext,
                    recentDialogue,
                    backendOnlyMode: isQwen,
                    webSearch: voiceCfg.delegationWebSearch
                  }),
                  reasoningEffort: voiceCfg.delegationReasoningEffort,
                  webSearch: voiceCfg.delegationWebSearch,
                  tools: serverToolSpecs
                }
              : { type: "client" }
          },
          events,
          { replayTurns, signal }
        );
      },
      executeServerToolCall: isServerDelegation
        ? async (call, signal) => {
            let parsedArgs: Record<string, unknown> = {};
            const raw = call.argumentsJson.trim();
            if (raw) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(raw);
              } catch {
                return { ok: false, output: JSON.stringify({ error: `Invalid JSON arguments for ${call.name}` }) };
              }
              if (!isRecord(parsed)) {
                return { ok: false, output: JSON.stringify({ error: `Arguments for ${call.name} must be a JSON object` }) };
              }
              parsedArgs = parsed;
            }
            const dispatched = await assistantTools.dispatcher.dispatch(
              { toolCallId: call.callId, toolName: call.name, args: parsedArgs },
              {
                threadId: thread.id,
                wakeId: orchestratorRef?.callId ?? "voice_assistant",
                scope: personalScope.buildToolScope(thread.id),
                signal
              }
            );
            const rawOut = dispatched.isError
              ? JSON.stringify({ error: dispatched.error ?? `${call.name} failed` })
              : typeof dispatched.result === "string"
                ? dispatched.result
                : JSON.stringify(dispatched.result ?? { ok: true });
            const output = rawOut.length > MAX_SERVER_TOOL_OUTPUT_CHARS
              ? `${rawOut.slice(0, MAX_SERVER_TOOL_OUTPUT_CHARS - 20)}… [truncated]`
              : rawOut;
            return { ok: !dispatched.isError, output };
          }
        : undefined,
      onServerDelegationUsage: isServerDelegation && input.llmCallStore
        ? (usage) => {
            const isQwen = voiceCfg.provider === "qwen";
            const recorder = new AgentLlmCallRecorder({
              store: input.llmCallStore ?? null,
              provider: isQwen ? "qwen" : voiceCfg.endpoint === "azure" ? "azure" : "openai",
              providerName: isQwen ? "voice-qwen" : voiceCfg.endpoint === "azure" ? "voice-azure" : "voice-openai",
              providerType: isQwen ? "qwen" : "openai",
              api: "responses",
              model: usage.model || voiceCfg.delegationModel.trim(),
              baseURL: isQwen
                ? (resolveQwenLiveWsUrl(voiceCfg) || voiceCfg.baseURL || "")
                : (voiceCfg.baseURL || DEFAULT_OPENAI_LIVE_URL),
              apiMode: "responses"
            });
            const callId = recorder.startCall({
              purpose: "voice_assistant",
              scopeType: "agent_thread",
              scopeId: thread.id,
              metadata: {
                delegationMode: "responses",
                delegationId: usage.delegationId,
                ...(usage.responseId ? { responseId: usage.responseId } : {}),
                ...(usage.webSearchRequests > 0 ? { webSearchRequests: usage.webSearchRequests } : {})
              }
            });
            recorder.finishCall(callId, {
              status: usage.status === "completed" ? "succeeded" : "failed",
              ...(usage.serviceTier ? { result: { facts: { serviceTier: usage.serviceTier } } } : {}),
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                totalTokens: usage.totalTokens,
                inputTokenDetails: {
                  cacheReadTokens: usage.cachedInputTokens,
                  cacheWriteTokens: usage.cacheWriteTokens
                },
                outputTokenDetails: {
                  reasoningTokens: usage.reasoningTokens
                }
              }
            });
          }
        : undefined,
      handleDelegation: async (delegationInput) => {
        await seedPromise;
        return assistantRunner.handleDelegation(delegationInput);
      },
      summarizeCall: async (summaryInput) => {
        await seedPromise;
        return assistantRunner.summarizeCall(summaryInput);
      },
      abortAssistant: (opts) => assistantRunner.abortCurrent(opts),
      subscribeSpokenUpdates: spokenUpdates
    });
    orchestratorRef = orchestrator;
    input.onCallCreated?.(orchestrator);
    return orchestrator;
  };
}

/** Reconciles any `voice_calls` rows left in `active` status after an abrupt
 *  process exit/crash: writes the markdown archive and posts a single silent
 *  summary card when >=1 user utterance was recorded, idempotently. */
export function reconcileAbandonedVoiceCalls(input: {
  callStore: VoiceCallStore;
  agentStore: AgentStore;
  archiveDir?: string;
  timeZone?: string;
  now?: () => number;
}): number {
  const archiveDir = input.archiveDir ?? path.join(personalAgentDir(), "voice-calls");
  const timeZone = input.timeZone ?? localTimeZone();
  const nowMs = (input.now ?? (() => Date.now()))();
  const active = input.callStore.listActiveCalls();
  let reconciled = 0;

  for (const call of active) {
    const entries = input.callStore.getEntries(call.id);
    const userTurns = entries.filter((e) => e.kind === "user").length;
    const startedMs = Date.parse(call.startedAt);
    const lastEntryMs = entries.length > 0 ? Date.parse(entries[entries.length - 1]!.createdAt) : startedMs;
    const computedDurationMs = Number.isFinite(startedMs)
      ? Math.max(call.durationMs, Math.max(0, (Number.isFinite(lastEntryMs) ? lastEntryMs : nowMs) - startedMs))
      : call.durationMs;

    if (userTurns === 0) {
      input.callStore.finalizeCall(call.id, {
        status: "ended",
        endReason: "server-restart",
        durationMs: computedDurationMs
      });
      reconciled += 1;
      continue;
    }

    const handoffCount = entries.filter((e) => e.kind === "handoff").length;
    const durationLabel = formatVoiceDuration(computedDurationMs);
    let transcriptFile = call.transcriptFile;
    if (!transcriptFile) {
      try {
        transcriptFile = writeVoiceCallArchive(archiveDir, { ...call, durationMs: computedDurationMs }, entries, timeZone);
      } catch {
        transcriptFile = null;
      }
    }
    const summary = call.summary ?? voiceCallFallbackSummary(durationLabel);
    input.callStore.runInTransaction(() => {
      let summaryMessageId = call.summaryMessageId
        ?? input.callStore.findSummaryMessageIdByCallId(call.personalThreadId, call.id);
      if (!summaryMessageId) {
        const text = voiceCallSummaryMessage({
          summary,
          transcriptFile: transcriptFile ?? "(unavailable)",
          durationLabel,
          handoffCount
        });
        const appended = input.agentStore.appendMessage({
          threadId: call.personalThreadId,
          role: "user",
          source: "voice",
          content: {
            type: "text",
            text,
            voiceCall: {
              callId: call.id,
              durationMs: computedDurationMs,
              transcriptFile: transcriptFile ?? "",
              handoffCount,
              protocol: call.protocol,
              model: call.model,
              summary
            }
          }
        });
        summaryMessageId = appended.id;
      }
      input.callStore.finalizeCall(call.id, {
        status: "ended",
        endReason: "server-restart",
        durationMs: computedDurationMs,
        summary,
        transcriptFile,
        summaryMessageId
      });
    });
    reconciled += 1;
  }

  return reconciled;
}
