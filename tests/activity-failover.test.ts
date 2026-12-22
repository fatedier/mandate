import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { ActivityFailoverPausesResponse, ActivityFailoverResponse, ActivityFailoverResumeResponse } from "../src/shared/api-contracts.js";
import { mountActivityRoutes } from "../src/server/modules/activity/activity-routes.js";
import { buildModelStatusList, listStickyFallbackThreads } from "../src/server/modules/activity/failover-status.js";
import { FailoverEventStore } from "../src/server/modules/activity/failover-store.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { ModelPauses, type ModelFallbackEvent, type ModelPauseEvent } from "../src/server/modules/llm/model-pauses.js";
import { runReview } from "../src/server/modules/skills/skill-review-run.js";
import type { AcpBackgroundCandidate } from "../src/server/modules/acp/acp-task-runner.js";
import { modelSwitchMetadata } from "../src/shared/model-switch.js";
import { freshStoresEnv, seedProject, seedWorker } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import type { Config, ResolvedProviderConfig } from "../src/server/config/types.js";

describe("ModelPauses snapshot & lifecycle events", () => {
  test("tracks degraded, paused, checking, extended, recovered, and resumed transitions", () => {
    let now = Date.parse("2026-12-11T10:00:00.000Z");
    const pauses = new ModelPauses({ now: () => now });
    const events: ModelPauseEvent[] = [];
    pauses.onEvent((e) => events.push(e));

    // 1. Degraded after 2 counted failures
    const err503 = Object.assign(new Error("503 upstream overloaded"), { statusCode: 503 });
    pauses.end("prv_a/m1", null, { error: err503 });
    pauses.end("prv_a/m1", null, { error: err503 });
    expect(pauses.snapshot()).toEqual([
      expect.objectContaining({
        ref: "prv_a/m1",
        status: "degraded",
        failureCount: 2,
        failureThreshold: 3,
        reason: "503 upstream overloaded"
      })
    ]);
    expect(events).toHaveLength(0);

    // 2. 3rd failure pauses the model
    pauses.end("prv_a/m1", null, { error: err503 });
    expect(pauses.snapshot()).toEqual([
      expect.objectContaining({
        ref: "prv_a/m1",
        status: "paused",
        kind: "other",
        reason: "503 upstream overloaded"
      })
    ]);
    expect(events.at(-1)?.type).toBe("paused");
    expect(events.at(-1)?.source).toBe("failures");

    // 3. Cooldown expires -> recovery check enters "checking"
    now += 10 * 60_000 + 1;
    const ticket = pauses.begin("prv_a/m1");
    expect(ticket).not.toBeNull();
    expect(pauses.snapshot()).toEqual([
      expect.objectContaining({ ref: "prv_a/m1", status: "checking" })
    ]);

    // 4. Failed check triples cooldown (10m -> 30m) and emits "extended"
    pauses.end("prv_a/m1", ticket, { error: err503 });
    expect(events.at(-1)?.type).toBe("extended");
    expect(events.at(-1)?.source).toBe("check_failed");
    expect(events.at(-1)?.durationMs).toBe(30 * 60_000);

    // 5. Manual clearModel emits "resumed"
    expect(pauses.clearModel("prv_a/m1", { source: "manual" })).toBe(true);
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: "resumed",
      ref: "prv_a/m1",
      source: "manual"
    }));
    expect(pauses.snapshot()).toEqual([]);

    // 6. Quota pause + quota probe early unlock emits "recovered"
    pauses.pause("prv_b/q1", { durationMs: 30 * 60_000, kind: "quota", reason: "quota exhausted" });
    expect(events.at(-1)?.type).toBe("paused");
    pauses.clearProvider("prv_b", { kind: "quota", source: "quota_probe", reason: "quota restored" });
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: "recovered",
      ref: "prv_b/q1",
      source: "quota_probe",
      reason: "quota restored"
    }));
  });
});

describe("Activity failover store & routes", () => {
  test("GET /api/activity/failover, POST /resume, and /summary modelPauses work end to end", async () => {
    const env = freshStoresEnv("md-failover-routes-");
    const pauses = new ModelPauses();
    const failoverEvents = new FailoverEventStore(env.store.db);

    const resolvedDroid: ResolvedProviderConfig = {
      provider: "acp",
      providerName: "prv_droid",
      providerType: "acp",
      model: "opus",
      modelRef: "prv_droid/opus",
      reasoningEffort: "medium",
      serviceTier: "",
      organizationId: "",
      apiKey: "",
      baseURL: "",
      acp: { preset: "droid", command: "droid", args: [] }
    };
    const resolvedAgy: ResolvedProviderConfig = {
      provider: "acp",
      providerName: "prv_agy",
      providerType: "acp",
      model: "gemini",
      modelRef: "prv_agy/gemini",
      reasoningEffort: "medium",
      serviceTier: "",
      organizationId: "",
      apiKey: "",
      baseURL: "",
      acp: { preset: "agy", command: "agy", args: [] }
    };
    const emptyResolved: ResolvedProviderConfig = {
      provider: "openai",
      providerName: "",
      providerType: "openai",
      model: "",
      modelRef: "",
      reasoningEffort: "medium",
      serviceTier: "",
      organizationId: "",
      apiKey: "",
      baseURL: ""
    };
    const cfg = {
      models: {
        default: {
          model: "prv_droid/opus",
          reasoningEffort: "medium",
          modelFallbacks: [{ model: "prv_agy/gemini", reasoningEffort: "medium" }]
        },
        providers: {
          prv_droid: {
            name: "Droid",
            type: "acp",
            apiKey: "",
            baseURL: "",
            models: ["opus"],
            acp: { preset: "droid", command: "droid", args: [] }
          },
          prv_agy: {
            name: "Agy",
            type: "acp",
            apiKey: "",
            baseURL: "",
            models: ["gemini"],
            acp: { preset: "agy", command: "agy", args: [] }
          },
          prv_voice: {
            name: "VoiceProvider",
            type: "openai",
            apiKey: "",
            baseURL: "",
            models: ["gpt-voice-1"]
          }
        },
        prices: { autoUpdate: false }
      },
      agent: {
        personal: resolvedDroid,
        personalFallbacks: [resolvedAgy],
        manager: resolvedDroid,
        managerFallbacks: [resolvedAgy],
        worker: resolvedDroid,
        workerFallbacks: [resolvedAgy],
        voiceAssistant: {
          ...emptyResolved,
          provider: "openai",
          providerName: "prv_voice",
          providerType: "openai",
          model: "gpt-voice-1",
          modelRef: "prv_voice/gpt-voice-1"
        },
        voiceAssistantFallbacks: [],
        voiceAssistantRouteSet: true,
        page: resolvedDroid,
        pageFallbacks: [],
        pageRouteSet: false,
        dream: resolvedDroid,
        dreamFallbacks: [],
        extraction: resolvedDroid,
        extractionFallbacks: [],
        judgementLlm: emptyResolved,
        judgementLlmFallbacks: [],
        decision: emptyResolved,
        personalAgentName: "Nova"
      }
    } as unknown as Pick<Config, "models" | "agent">;

    const labelFor = (ref: string) => {
      const slash = ref.indexOf("/");
      if (slash < 0) return ref;
      const pid = ref.slice(0, slash);
      const name = cfg.models.providers[pid]?.name ?? pid;
      return `${name}/${ref.slice(slash + 1)}`;
    };
    pauses.onEvent((event) => failoverEvents.recordPauseEvent(event, labelFor));

    // Seed an active paused model
    pauses.pause("prv_droid/opus", {
      durationMs: 25 * 60_000,
      kind: "other",
      reason: "timed out"
    });

    // Seed an open manager thread stuck on sticky fallback + an archived one (must be excluded)
    const openThread = env.agentStore.createManagerThread("Release checklist");
    env.agentStore.setThreadFallbackState(openThread.id, {
      stickyModelRef: "prv_agy/gemini",
      stickyFromRef: "prv_droid/opus",
      activeFallbackRef: "prv_agy/gemini"
    });
    const stickyMsg = env.agentStore.appendMessage({
      threadId: openThread.id,
      role: "system",
      source: "model-switch",
      content: {
        type: "text",
        text: "Switched from Droid/opus to Agy/gemini (timed out)",
        metadata: modelSwitchMetadata({
          fromRef: "prv_droid/opus",
          toRef: "prv_agy/gemini",
          fromLabel: "Droid/opus",
          toLabel: "Agy/gemini",
          fromKind: "acp",
          toKind: "acp",
          reason: "timed out",
          sticky: true
        })
      }
    });
    // Advance fallback_state.updated_at by 1 hour to simulate a much later temporary bridge update
    env.store.db
      .prepare("update agent_thread_fallback_state set updated_at = ? where thread_id = ?")
      .run(Date.parse(stickyMsg.createdAt) + 60 * 60_000, openThread.id);

    // Simulate >20 temporary native API bridge + return cycles while still sticky on B:
    // sticky_from_ref is overwritten to B and >20 newer model-switch notices sit above the lock notice.
    env.agentStore.setThreadFallbackState(openThread.id, {
      stickyModelRef: "prv_agy/gemini",
      stickyFromRef: "prv_agy/gemini",
      activeFallbackRef: "prv_voice/gpt-voice-1"
    });
    for (let i = 0; i < 22; i += 1) {
      env.agentStore.appendMessage({
        threadId: openThread.id,
        role: "system",
        source: "model-switch",
        content: {
          type: "text",
          text: "Switched from Agy/gemini to VoiceProvider/gpt-voice-1 (rate limit)",
          metadata: modelSwitchMetadata({
            fromRef: "prv_agy/gemini",
            toRef: "prv_voice/gpt-voice-1",
            fromLabel: "Agy/gemini",
            toLabel: "VoiceProvider/gpt-voice-1",
            fromKind: "acp",
            toKind: "native",
            reason: "rate limit",
            sticky: false
          })
        }
      });
    }

    // Seed a thread whose stored sticky ref was removed from the active route (must be excluded)
    const staleRouteThread = env.agentStore.createManagerThread("Removed sticky model");
    env.agentStore.setThreadFallbackState(staleRouteThread.id, {
      stickyModelRef: "prv_removed/old-model",
      stickyFromRef: "prv_droid/opus",
      activeFallbackRef: "prv_removed/old-model"
    });

    const archivedThread = env.agentStore.createManagerThread("Old archived thread");
    env.agentStore.setThreadFallbackState(archivedThread.id, {
      stickyModelRef: "prv_agy/gemini",
      stickyFromRef: "prv_droid/opus",
      activeFallbackRef: "prv_agy/gemini"
    });
    env.agentStore.archiveThread(archivedThread.id);

    // Seed an archived worker whose agent_thread row remains unarchived (must be excluded)
    const projectId = seedProject(env.projects, { name: "Demo", workingDir: "/tmp/demo-failover" });
    const retiredWorkerId = seedWorker(env.workers, projectId, {
      name: "retired-worker",
      ownerThreadId: openThread.id
    });
    const retiredWorkerThread = env.agentStore.getOrCreateThread("worker", retiredWorkerId);
    env.agentStore.setThreadFallbackState(retiredWorkerThread.id, {
      stickyModelRef: "prv_agy/gemini",
      stickyFromRef: "prv_droid/opus",
      activeFallbackRef: "prv_agy/gemini"
    });
    env.workers.archive(retiredWorkerId);

    // Verify model-switch lookup uses the dedicated partial index instead of scanning full transcripts
    const plan = env.store.db
      .prepare(
        `explain query plan
         select content, created_at
           from agent_messages indexed by idx_agent_messages_model_switch
          where thread_id = ? and source = 'model-switch'
          order by seq desc limit 20`
      )
      .all(openThread.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes("idx_agent_messages_model_switch"))).toBe(true);

    // Seed a switch event and check dedupe
    const firstId = failoverEvents.record({
      kind: "switch",
      group: "switch",
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: "prv_droid/opus",
      fromLabel: "Droid/opus",
      reason: "timed out",
      detail: "sticky",
      sticky: true,
      scopeType: "agent_thread",
      scopeId: openThread.id,
      dedupeWindowMs: 5 * 60_000
    });
    const dupId = failoverEvents.record({
      kind: "switch",
      group: "switch",
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: "prv_droid/opus",
      fromLabel: "Droid/opus",
      reason: "timed out",
      detail: "sticky",
      sticky: true,
      scopeType: "agent_thread",
      scopeId: openThread.id,
      dedupeWindowMs: 5 * 60_000
    });
    expect(firstId).not.toBeNull();
    expect(dupId).toBeNull();

    const app = new Hono();
    mountActivityRoutes(app, {
      store: env.store,
      config: cfg,
      modelPauses: pauses,
      failoverEvents
    });

    // 1. Live pauses endpoint returns paused-model banner data without touching summary cache
    const pausesRes = await app.request("/api/activity/failover/pauses");
    expect(pausesRes.status).toBe(200);
    const livePauses = (await pausesRes.json()) as ActivityFailoverPausesResponse;
    expect(livePauses.paused).toEqual([
      expect.objectContaining({
        ref: "prv_droid/opus",
        label: "Droid/opus",
        kind: "other",
        reason: "timed out"
      })
    ]);

    // 2. Failover endpoint returns sorted statuses, open sticky threads only, and filtered history
    const failoverRes = await app.request("/api/activity/failover?days=7");
    expect(failoverRes.status).toBe(200);
    const failover = (await failoverRes.json()) as ActivityFailoverResponse;
    expect(failover.pausedCount).toBe(1);
    expect(failover.models.map((m) => [m.ref, m.status])).toEqual([
      ["prv_droid/opus", "paused"],
      ["prv_agy/gemini", "healthy"],
      ["prv_voice/gpt-voice-1", "healthy"]
    ]);
    expect(failover.models[0]?.routes).toContain("Personal #1");
    expect(failover.models[2]?.routes).toEqual(["Voice #1"]);
    expect(failover.stickyThreads).toHaveLength(1);
    expect(failover.stickyThreads[0]).toEqual(
      expect.objectContaining({
        threadId: openThread.id,
        title: "Release checklist",
        fromLabel: "Droid/opus",
        toLabel: "Agy/gemini",
        reason: "timed out",
        updatedAt: stickyMsg.createdAt,
        link: { to: "thread", threadId: openThread.id }
      })
    );
    expect(failover.events.map((e) => e.kind)).toEqual(["switch", "paused"]);
    expect(failover.events[0]?.link).toEqual({ to: "thread", threadId: openThread.id });
    expect(failover.events[0]?.scopeLabel).toBe("Release checklist");
    expect(failover.summary).toEqual({
      switches: 1,
      pauses: 1,
      mostPaused: { ref: "prv_droid/opus", label: "Droid/opus", count: 1 }
    });

    // Filter by type=switch (window summary stays unfiltered across the 7d window)
    const switchesOnly = (await (await app.request("/api/activity/failover?days=7&type=switch")).json()) as ActivityFailoverResponse;
    expect(switchesOnly.events.map((e) => e.kind)).toEqual(["switch"]);
    expect(switchesOnly.summary).toEqual(failover.summary);

    // 3. POST /resume clears pause and records a "resumed" event
    const badRes = await app.request("/api/activity/failover/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(badRes.status).toBe(400);

    const resumeRes = await app.request("/api/activity/failover/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelRef: "prv_droid/opus" })
    });
    expect(resumeRes.status).toBe(200);
    const resumed = (await resumeRes.json()) as ActivityFailoverResumeResponse;
    expect(resumed).toEqual({ ok: true, resumed: true, modelRef: "prv_droid/opus" });

    const afterRes = (await (await app.request("/api/activity/failover?days=7")).json()) as ActivityFailoverResponse;
    expect(afterRes.pausedCount).toBe(0);
    expect(afterRes.models.every((m) => m.status === "healthy")).toBe(true);
    expect(afterRes.events[0]?.kind).toBe("resumed");

    // 4. Prune deletes events older than cutoff
    expect(failoverEvents.pruneOlderThan(new Date(Date.now() + 60_000).toISOString())).toBe(3);
  });

  test("preserves fallback events across multi-segment ACP background routes", async () => {
    const pauses = new ModelPauses();
    const fallbacks: ModelFallbackEvent[] = [];
    pauses.onFallback((e) => fallbacks.push(e));

    const makeAcpCandidate = (
      provider: string,
      modelName: string,
      runImpl: AcpBackgroundCandidate["runner"]["run"]
    ): AcpBackgroundCandidate => ({
      kind: "acp",
      provider,
      modelName,
      target: {
        providerName: provider,
        providerType: "acp",
        model: modelName,
        modelRef: `${provider}/${modelName}`,
        reasoningEffort: "provider-default",
        serviceTier: "",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        acp: { command: "mock-acp", args: [] }
      } as unknown as ResolvedProviderConfig,
      runner: { run: runImpl },
      recorder: {
        modelRef: () => `${provider}/${modelName}`
      } as unknown as AcpBackgroundCandidate["recorder"]
    });

    const first = makeAcpCandidate("prv_acp1", "m1", async () => {
      throw Object.assign(new Error("503 upstream overloaded"), { statusCode: 503 });
    });
    const second = makeAcpCandidate("prv_acp2", "m2", async () => ({
      text: "Review complete",
      cutOff: false,
      stopReason: "end_turn",
      contextTokens: null,
      stepCount: 1,
      toolSteps: 0,
      stepLimitHit: false,
      callId: null,
      latencyMs: 5
    }));

    const outcome = await runReview({
      runId: "rev_1",
      threadId: "thr_review",
      candidates: [first, second],
      modelPauses: pauses,
      system: "review",
      opening: "check skill",
      tools: [],
      state: { finished: null }
    });

    expect(outcome).toEqual({ ok: true, reason: "Review complete" });
    expect(fallbacks).toEqual([
      expect.objectContaining({
        fromRef: "prv_acp1/m1",
        toRef: "prv_acp2/m2",
        reason: "503 upstream overloaded",
        scopeType: "agent_thread",
        scopeId: "thr_review",
        scopeLabel: "Skill review"
      })
    ]);
  });

  test("includes inherited voice route and sticky threads with stale unlisted model_override", () => {
    const env = freshStoresEnv();
    const resolved = (providerName: string, model: string, providerType: "acp" | "openai"): ResolvedProviderConfig => ({
      provider: providerName,
      providerName,
      providerType,
      model,
      modelRef: `${providerName}/${model}`,
      reasoningEffort: "medium",
      serviceTier: "",
      organizationId: "",
      apiKey: "",
      baseURL: ""
    });
    const primary = resolved("prv_droid", "opus", "acp");
    const fallback = resolved("prv_agy", "gemini", "acp");
    const voice = resolved("prv_voice", "gpt-voice-1", "openai");
    const cfg = {
      models: {
        providers: {
          prv_droid: { name: "Droid", type: "acp", models: [{ id: "opus" }], acp: { command: "droid" } },
          prv_agy: { name: "Agy", type: "acp", models: [{ id: "gemini" }], acp: { command: "agy" } },
          prv_voice: { name: "VoiceProvider", type: "openai", models: [{ id: "gpt-voice-1" }] }
        }
      },
      agent: {
        personal: primary,
        personalFallbacks: [fallback],
        manager: primary,
        managerFallbacks: [fallback],
        worker: primary,
        workerFallbacks: [fallback],
        voiceAssistantRouteSet: false,
        voiceAssistant: voice,
        voiceAssistantFallbacks: [],
        pageRouteSet: false,
        page: primary,
        pageFallbacks: [],
        dream: primary,
        dreamFallbacks: [],
        extraction: primary,
        extractionFallbacks: [],
        judgementLlm: { ...primary, model: "", modelRef: "" },
        judgementLlmFallbacks: [],
        decision: { ...primary, model: "", modelRef: "" }
      }
    } as unknown as Pick<Config, "models" | "agent">;

    const resolveName = (id: string | null | undefined, fb?: string | null) =>
      id === "prv_voice" ? "VoiceProvider" : id === "prv_droid" ? "Droid" : id === "prv_agy" ? "Agy" : (fb ?? id ?? "");

    // 1. Inherited voiceAssistant route appears in model status even when voiceAssistantRouteSet is false
    const models = buildModelStatusList({ config: cfg, resolveProviderName: resolveName });
    expect(models.find((m) => m.ref === "prv_voice/gpt-voice-1")).toEqual(
      expect.objectContaining({
        ref: "prv_voice/gpt-voice-1",
        status: "healthy",
        routes: ["Voice #1"]
      })
    );

    // 2. Thread with stale unlisted model_override is treated as Default and remains listed when sticky-locked
    const staleOverrideThread = env.agentStore.createManagerThread("Stale override sticky");
    env.agentStore.setThreadModelOverride(staleOverrideThread.id, "prv_deleted/ghost");
    env.agentStore.setThreadFallbackState(staleOverrideThread.id, {
      stickyModelRef: "prv_agy/gemini",
      stickyFromRef: "prv_droid/opus",
      activeFallbackRef: "prv_agy/gemini"
    });

    // Thread with an active listed model_override must still be excluded
    const activeOverrideThread = env.agentStore.createManagerThread("Active override");
    env.agentStore.setThreadModelOverride(activeOverrideThread.id, "prv_droid/opus");
    env.agentStore.setThreadFallbackState(activeOverrideThread.id, {
      stickyModelRef: "prv_agy/gemini",
      stickyFromRef: "prv_droid/opus",
      activeFallbackRef: "prv_agy/gemini"
    });

    const withConfigOnly = listStickyFallbackThreads({
      db: env.store.db,
      config: cfg,
      resolveProviderName: resolveName
    });
    expect(withConfigOnly.map((t) => t.threadId)).toEqual([staleOverrideThread.id]);

    const withThreadModels = listStickyFallbackThreads({
      db: env.store.db,
      config: cfg,
      threadModels: {
        state: (threadId) =>
          threadId === staleOverrideThread.id
            ? { default: { ref: "prv_droid/opus" }, override: null, stickyFallback: { ref: "prv_agy/gemini" } }
            : { default: { ref: "prv_droid/opus" }, override: { ref: "prv_droid/opus" }, stickyFallback: null }
      },
      resolveProviderName: resolveName
    });
    expect(withThreadModels.map((t) => t.threadId)).toEqual([staleOverrideThread.id]);
  });

  test("records native fallback events across a paused ACP segment when outer planFallbackOutcome emits no notice", async () => {
    const env = freshStoresEnv();
    const pauses = new ModelPauses({ log: () => {} });
    const fallbacks: ModelFallbackEvent[] = [];
    pauses.onFallback((e) => fallbacks.push(e));
    pauses.pause("acp/b", { durationMs: 10 * 60_000, kind: "other", reason: "acp paused" });

    const err503 = () => Object.assign(new Error("503 upstream overloaded"), { statusCode: 503 });
    const failA = createMockLLM([{ error: err503() }, { error: err503() }]);
    const failB = createMockLLM([{ error: err503() }, { error: err503() }]);
    const failC = createMockLLM([{ error: err503() }, { error: err503() }, { error: err503() }, { error: err503() }]);
    const okModel = createMockLLM([
      { text: "Recovered on D" },
      { text: "Recovered on D again" },
      { text: "Recovered on D after B failed" }
    ]);

    const acpTarget: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "acp",
      model: "b",
      modelRef: "acp/b",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: { preset: "droid", command: "droid", args: ["acp"] }
    };

    let includeNativeB = false;
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: okModel,
      modelPauses: pauses,
      turnCandidatesForThread: () =>
        includeNativeB
          ? [
              { kind: "native", candidate: { model: failA, meta: { provider: "openai", providerName: "api", model: "a" } } },
              { kind: "native", candidate: { model: failB, meta: { provider: "openai", providerName: "api", model: "b" } } },
              { kind: "acp", target: acpTarget },
              { kind: "native", candidate: { model: okModel, meta: { provider: "openai", providerName: "api", model: "d" } } }
            ]
          : [
              { kind: "native", candidate: { model: failA, meta: { provider: "openai", providerName: "api", model: "a" } } },
              { kind: "acp", target: acpTarget },
              { kind: "native", candidate: { model: failC, meta: { provider: "openai", providerName: "api", model: "c" } } },
              { kind: "native", candidate: { model: okModel, meta: { provider: "openai", providerName: "api", model: "d" } } }
            ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);

    // 1. native A fails -> ACP B paused -> native C fails -> native D succeeds: records api/a -> api/d
    const m1 = env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Hello 1" }
    });
    await wakeAndWait(thread.id, "user", m1.id);
    expect(fallbacks).toEqual([
      expect.objectContaining({
        fromRef: "api/a",
        toRef: "api/d",
        scopeType: "agent_thread",
        scopeId: thread.id
      })
    ]);

    // 2. Now pause api/a too: api/a skipped -> ACP B paused -> native C fails -> native D succeeds: records api/c -> api/d
    fallbacks.length = 0;
    pauses.pause("api/a", { durationMs: 10 * 60_000, kind: "other", reason: "a paused" });
    const m2 = env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Hello 2" }
    });
    await wakeAndWait(thread.id, "user", m2.id);
    expect(fallbacks).toEqual([
      expect.objectContaining({
        fromRef: "api/c",
        toRef: "api/d",
        scopeType: "agent_thread",
        scopeId: thread.id
      })
    ]);

    // 3. native A paused + native B fails in segment 1 -> ACP paused -> native D succeeds in segment 2: records api/b -> api/d
    fallbacks.length = 0;
    includeNativeB = true;
    const m3 = env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Hello 3" }
    });
    await wakeAndWait(thread.id, "user", m3.id);
    expect(fallbacks).toEqual([
      expect.objectContaining({
        fromRef: "api/b",
        toRef: "api/d",
        scopeType: "agent_thread",
        scopeId: thread.id
      })
    ]);
  });

  test("FailoverEventStore attributes subagent switch events to their parent thread/worker and links to the parent", () => {
    const env = freshStoresEnv("md-failover-subagent-");
    const failoverEvents = new FailoverEventStore(env.store.db);
    const backgroundTasks = new BackgroundTaskStore(env.store.db);

    const personalThread = env.agentStore.getOrCreatePersonalThread();
    const managerThread = env.agentStore.createManagerThread("Docs cleanup round 2");
    const projectId = seedProject(env.projects, { name: "proj-a", workingDir: "/tmp/proj-a" });
    const workerId = seedWorker(env.workers, projectId, { name: "Audit worker", ownerThreadId: managerThread.id });
    const workerThread = env.agentStore.getOrCreateThread("worker", workerId);

    const mgrSubThread = env.agentStore.createSubagentThread("task_mgr_sub");
    backgroundTasks.create({
      id: "task_mgr_sub",
      parentThreadId: managerThread.id,
      childThreadId: mgrSubThread.id,
      type: "general",
      title: "Round 2 audit nova-rest",
      task: "Audit nova-rest"
    });

    const wrkSubThread = env.agentStore.createSubagentThread("task_wrk_sub");
    backgroundTasks.create({
      id: "task_wrk_sub",
      parentThreadId: workerThread.id,
      childThreadId: wrkSubThread.id,
      type: "general",
      title: "Inspect test fixtures",
      task: "Check fixtures"
    });

    const persSubThread = env.agentStore.createSubagentThread("task_pers_sub");
    backgroundTasks.create({
      id: "task_pers_sub",
      parentThreadId: personalThread.id,
      childThreadId: persSubThread.id,
      type: "general",
      title: "Check deploy health",
      task: "Check deploy"
    });

    const untitledSubThread = env.agentStore.createSubagentThread("task_untitled_sub");
    backgroundTasks.create({
      id: "task_untitled_sub",
      parentThreadId: managerThread.id,
      childThreadId: untitledSubThread.id,
      type: "general",
      title: "   ",
      task: "Unnamed task"
    });

    const orphanSubThread = env.agentStore.createSubagentThread("task_orphan_sub");

    const base = Date.parse("2026-12-14T06:40:00.000Z");
    const recordFor = (scopeId: string, offsetMs: number) => {
      failoverEvents.record({
        kind: "switch",
        group: "switch",
        modelRef: "agy/gemini",
        modelLabel: "agy/gemini",
        fromRef: "droid/sonnet",
        fromLabel: "droid/sonnet",
        reason: "timed out",
        detail: "sticky",
        sticky: true,
        scopeType: "agent_thread",
        scopeId,
        createdAt: new Date(base + offsetMs).toISOString()
      });
    };

    recordFor(orphanSubThread.id, 1000);
    recordFor(untitledSubThread.id, 2000);
    recordFor(persSubThread.id, 3000);
    recordFor(wrkSubThread.id, 4000);
    recordFor(mgrSubThread.id, 5000);

    const { events } = failoverEvents.list({
      days: 7,
      personalAgentName: "Nova",
      now: base + 10_000
    });

    expect(events.map((e) => ({ scopeLabel: e.scopeLabel, link: e.link }))).toEqual([
      {
        scopeLabel: "Docs cleanup round 2 · Subagent (Round 2 audit nova-rest)",
        link: { to: "thread", threadId: managerThread.id }
      },
      {
        scopeLabel: "Audit worker · Subagent (Inspect test fixtures)",
        link: { to: "worker", threadId: managerThread.id, workerId }
      },
      {
        scopeLabel: "Nova · Subagent (Check deploy health)",
        link: { to: "agent" }
      },
      {
        scopeLabel: "Docs cleanup round 2 · Subagent",
        link: { to: "thread", threadId: managerThread.id }
      },
      {
        scopeLabel: "Subagent",
        link: null
      }
    ]);
  });

  test("FailoverEventStore & GET /api/activity/failover paginate with default 20 limit, keyset (before, beforeId) tiebreaker, totalEvents, and hasMore", async () => {
    const env = freshStoresEnv("md-failover-paging-");
    const failoverEvents = new FailoverEventStore(env.store.db);
    const now = Date.now();

    // Seed 25 events, with 4 sharing the exact same created_at across the page boundary.
    const sharedTs = new Date(now - 60_000).toISOString();
    const insertedIds: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const isStatus = i % 5 === 0;
      const createdAt =
        i >= 3 && i <= 6
          ? sharedTs
          : new Date(now - (25 - i) * 60_000).toISOString();
      const id = failoverEvents.record({
        kind: isStatus ? "paused" : "switch",
        group: isStatus ? "status" : "switch",
        modelRef: "prv_a/m1",
        modelLabel: "A/m1",
        fromRef: isStatus ? null : "prv_b/m2",
        fromLabel: isStatus ? null : "B/m2",
        reason: `ev ${i}`,
        createdAt
      });
      expect(id).not.toBeNull();
      insertedIds.push(id!);
    }

    const app = new Hono();
    mountActivityRoutes(app, {
      store: env.store,
      failoverEvents
    });

    // Page 1 uses default limit=20 and returns totalEvents=25, hasMore=true.
    const page1 = (await (await app.request("/api/activity/failover?days=7")).json()) as ActivityFailoverResponse;
    expect(page1.events).toHaveLength(20);
    expect(page1.totalEvents).toBe(25);
    expect(page1.hasMore).toBe(true);

    // Page 2 resumes from (before, beforeId) with zero overlap or skipped rows.
    const last1 = page1.events.at(-1)!;
    const qs = new URLSearchParams({ days: "7", before: last1.createdAt, beforeId: last1.id });
    const page2 = (await (await app.request(`/api/activity/failover?${qs}`)).json()) as ActivityFailoverResponse;
    expect(page2.events).toHaveLength(5);
    expect(page2.totalEvents).toBe(25);
    expect(page2.hasMore).toBe(false);

    const combinedIds = [...page1.events, ...page2.events].map((e) => e.id);
    expect(new Set(combinedIds).size).toBe(25);
    expect(combinedIds.sort()).toEqual([...insertedIds].sort());

    // Verify tiebreaker splits the 4 identical-timestamp rows cleanly across a small page boundary.
    const small1 = failoverEvents.list({ days: 7, limit: 2, now: now + 5_000 });
    const smallIds = new Set(small1.events.map((e) => e.id));
    let cursor = small1.events.at(-1)!;
    let more = small1.hasMore;
    let pages = 1;
    while (more) {
      const next = failoverEvents.list({
        days: 7,
        limit: 2,
        before: cursor.createdAt,
        beforeId: cursor.id,
        now: now + 5_000
      });
      for (const ev of next.events) {
        expect(smallIds.has(ev.id)).toBe(false);
        smallIds.add(ev.id);
      }
      more = next.hasMore;
      if (next.events.length > 0) cursor = next.events.at(-1)!;
      pages += 1;
    }
    expect(smallIds.size).toBe(25);
    expect(pages).toBe(13);

    // Filtered count reflects the filter independently of cursor.
    const statusOnly = (await (await app.request("/api/activity/failover?days=7&type=status&limit=2")).json()) as ActivityFailoverResponse;
    expect(statusOnly.events).toHaveLength(2);
    expect(statusOnly.totalEvents).toBe(5);
    expect(statusOnly.hasMore).toBe(true);
  });

  test("recordPauseEvent deduplicates restart quota_guard pauses until recovery or reason change", () => {
    const env = freshStoresEnv("md-failover-quota-dedupe-");
    const failoverEvents = new FailoverEventStore(env.store.db);

    const first = failoverEvents.recordPauseEvent(
      {
        type: "paused",
        ref: "prv_agy/gemini",
        kind: "quota",
        until: Date.now() + 6 * 3_600_000,
        durationMs: 6 * 3_600_000,
        reason: "Weekly Limit Remaining 10% < 15%",
        source: "quota_guard"
      },
      (ref) => ref
    );
    expect(first).not.toBeNull();

    // Simulated restart re-applying the same quota guard window (even as remaining % ticks down) does not append a duplicate row
    const duplicate = failoverEvents.recordPauseEvent(
      {
        type: "paused",
        ref: "prv_agy/gemini",
        kind: "quota",
        until: Date.now() + 5 * 3_600_000,
        durationMs: 5 * 3_600_000,
        reason: "Weekly Limit Remaining 9% < 15%",
        source: "quota_guard"
      },
      (ref) => ref
    );
    expect(duplicate).toBeNull();

    // A different quota reason or an intervening recovery allows recording a new paused row
    const changed = failoverEvents.recordPauseEvent(
      {
        type: "paused",
        ref: "prv_agy/gemini",
        kind: "quota",
        until: Date.now() + 4 * 3_600_000,
        durationMs: 4 * 3_600_000,
        reason: "5h Limit Remaining 5% < 15%",
        source: "quota_guard"
      },
      (ref) => ref
    );
    expect(changed).not.toBeNull();

    failoverEvents.recordPauseEvent(
      {
        type: "resumed",
        ref: "prv_agy/gemini",
        kind: "quota",
        until: null,
        durationMs: null,
        reason: "quota guard disabled",
        source: "settings_saved"
      },
      (ref) => ref
    );

    const afterResume = failoverEvents.recordPauseEvent(
      {
        type: "paused",
        ref: "prv_agy/gemini",
        kind: "quota",
        until: Date.now() + 4 * 3_600_000,
        durationMs: 4 * 3_600_000,
        reason: "5h Limit Remaining 5% < 15%",
        source: "quota_guard"
      },
      (ref) => ref
    );
    expect(afterResume).not.toBeNull();
    expect(failoverEvents.list({ days: 7 }).totalEvents).toBe(4);

    // Bridge switch deduplication suppresses uninterrupted repeats for the same thread,
    // but records a fresh switch if an intervening return happened within the window.
    const sw1 = failoverEvents.record({
      kind: "switch",
      group: "switch",
      modelRef: "prv_cindy/gemini",
      modelLabel: "Cindy/gemini",
      fromRef: "prv_agy/gemini",
      fromLabel: "Agy/gemini",
      reason: "model paused",
      detail: "temporary bridge",
      scopeType: "agent_thread",
      scopeId: "thr_bridge_1",
      dedupeWindowMs: 15 * 60_000
    });
    expect(sw1).not.toBeNull();
    const swDup = failoverEvents.record({
      kind: "switch",
      group: "switch",
      modelRef: "prv_cindy/gemini",
      modelLabel: "Cindy/gemini",
      fromRef: "prv_agy/gemini",
      fromLabel: "Agy/gemini",
      reason: "model paused",
      detail: "temporary bridge",
      scopeType: "agent_thread",
      scopeId: "thr_bridge_1",
      dedupeWindowMs: 15 * 60_000
    });
    expect(swDup).toBeNull();
    const ret = failoverEvents.record({
      kind: "return",
      group: "switch",
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: "prv_cindy/gemini",
      fromLabel: "Cindy/gemini",
      reason: "primary recovered",
      detail: "temporary bridge ended",
      scopeType: "agent_thread",
      scopeId: "thr_bridge_1"
    });
    expect(ret).not.toBeNull();
    const swAfterReturn = failoverEvents.record({
      kind: "switch",
      group: "switch",
      modelRef: "prv_cindy/gemini",
      modelLabel: "Cindy/gemini",
      fromRef: "prv_agy/gemini",
      fromLabel: "Agy/gemini",
      reason: "model paused",
      detail: "temporary bridge",
      scopeType: "agent_thread",
      scopeId: "thr_bridge_1",
      dedupeWindowMs: 15 * 60_000
    });
    expect(swAfterReturn).not.toBeNull();
  });
});
