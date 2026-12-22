import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import {
  computeAutoScreenThreshold,
  DecisionScreenCalibrationStore,
  SCREEN_CALIBRATION_POLICY
} from "../src/server/modules/manager-checks/screen-calibration.js";
import type { JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import {
  MONITOR_CHECK_PURPOSE,
  reviewCommandMonitor,
  type CommandMonitorReviewInput
} from "../src/server/modules/agent/command-monitor-review.js";
import { reviewCalls, type ReviewedCall } from "../src/server/modules/tool-review/reviewer.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { API_ROUTES } from "../src/shared/api-contracts.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

let env: StoresEnv | null = null;
afterEach(() => {
  env?.cleanup();
  env = null;
});

function recorder(model = "m", provider = "gw") {
  return new AgentLlmCallRecorder({
    store: env!.store,
    provider: "openai-compatible",
    providerId: provider,
    providerName: provider,
    model,
    baseURL: "",
    apiMode: "streamText"
  });
}

function decisionCandidate(
  model: string,
  answerYes: number,
  provider = "gw"
): JudgementCandidate {
  return {
    kind: "decision",
    baseURL: "https://gw.example/v1",
    apiKey: "sk-gw",
    model,
    recorder: recorder(model, provider),
    fetch: async (input, init) => {
      const body = await new Request(input, init).json() as { questions: Record<string, unknown> };
      const answers = Object.fromEntries(
        Object.keys(body.questions).map((key) => [
          key,
          { type: "choice", choice: answerYes >= 0.5 ? "yes" : "no", probabilities: { yes: answerYes, no: 1 - answerYes } }
        ])
      );
      return Response.json({
        id: "gen-dec-cal",
        model,
        answers,
        usage: { input_tokens: 10, output_tokens: 1 }
      });
    }
  };
}

function chatCandidate(texts: Array<string | Error>): JudgementCandidate {
  const model = createMockLLM(
    texts.map((t) => (t instanceof Error ? { error: t } : { text: t, finishReason: "stop" as const })),
    { mode: "stream" }
  );
  return { kind: "chat", model, provider: "openai-compatible", supportsReasoning: false, recorder: recorder("judge-chat") };
}

function sampleMonitorInput(threadId: string): CommandMonitorReviewInput {
  return {
    threadId,
    monitorId: "mon_cal_1",
    command: `curl -fsS https://api.example.com/status`,
    description: "Wait for API readiness",
    note: "Continue once healthy.",
    wakeWhen: "succeeds",
    everyMs: 60_000,
    timeoutMs: 1_800_000,
    firstRun: { exitCode: 1, output: "", stderr: "" }
  };
}

function sampleToolCall(id: string): ReviewedCall {
  return {
    call: { toolCallId: id, toolName: "bash", args: { command: "rm -rf /tmp/build" } },
    context: {
      trimmed: `Tool: bash\nArgs: {"command":"rm -rf /tmp/build"}`,
      full: async () => `Full context for ${id}`
    }
  };
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

test("computeAutoScreenThreshold handles warmup, zero-positive cap, model separation, and AIMD smoothing", () => {
  // Below warmup count -> stays at warmup threshold.
  const few = Array.from({ length: 14 }, () => ({ probability: 0.05, positive: false, weight: 1 }));
  expect(computeAutoScreenThreshold("monitor_check", few, null, true)).toEqual({
    threshold: SCREEN_CALIBRATION_POLICY.monitor_check.warmupThreshold,
    source: "warmup"
  });

  // 15 clean negatives on a conservative model -> stays low near p90 + 0.05, never jumps to 0.45.
  const conservativeNegs = Array.from({ length: 15 }, (_, i) => ({
    probability: 0.02 + (i % 5) * 0.02, // 0.02..0.10
    positive: false,
    weight: 1
  }));
  const zeroPos = computeAutoScreenThreshold("monitor_check", conservativeNegs, 0.15, true);
  expect(zeroPos.source).toBe("auto");
  expect(zeroPos.threshold).toBeLessThanOrEqual(0.16);

  // Conservative model with real positives at 0.21..0.38 and negatives at 0.02..0.11 -> ~0.12..0.20.
  const conservativeMixed = [
    ...Array.from({ length: 20 }, () => ({ probability: 0.06, positive: false, weight: 1 })),
    { probability: 0.11, positive: false, weight: 1 },
    { probability: 0.21, positive: true, weight: 1 },
    { probability: 0.29, positive: true, weight: 1 },
    { probability: 0.36, positive: true, weight: 1 }
  ];
  const cons = computeAutoScreenThreshold("monitor_check", conservativeMixed, 0.15, true);
  expect(cons.threshold).toBeGreaterThanOrEqual(0.12);
  expect(cons.threshold).toBeLessThanOrEqual(0.22);

  // Overconfident model with positives at 0.70..0.95 and negatives at 0.30..0.60 -> lifts near ~0.62..0.70.
  const overconfident = [
    ...Array.from({ length: 15 }, (_, i) => ({ probability: 0.30 + (i % 6) * 0.06, positive: false, weight: 1 })),
    { probability: 0.70, positive: true, weight: 1 },
    { probability: 0.82, positive: true, weight: 1 },
    { probability: 0.91, positive: true, weight: 1 }
  ];
  const over = computeAutoScreenThreshold("monitor_check", overconfident, 0.15, true);
  expect(over.threshold).toBeGreaterThanOrEqual(0.60);
  expect(over.threshold).toBeLessThanOrEqual(0.70);

  // Post-warmup AIMD: upward moves are damped (max +0.05), downward drops apply immediately.
  const dampedUp = computeAutoScreenThreshold("monitor_check", overconfident, 0.40, false);
  expect(dampedUp.threshold).toBeLessThanOrEqual(0.45);
  const fastDrop = computeAutoScreenThreshold("monitor_check", conservativeMixed, 0.50, false);
  expect(fastDrop.threshold).toBeLessThanOrEqual(0.22);

  // Small upward gaps (0.01..0.02) still advance instead of stalling at two-decimal rounding.
  const closeGapObs = [
    ...Array.from({ length: 20 }, () => ({ probability: 0.20, positive: false, weight: 1 })),
    ...Array.from({ length: 5 }, () => ({ probability: 0.35, positive: true, weight: 1 }))
  ];
  let stepped = 0.19;
  for (let i = 0; i < 3; i++) {
    stepped = computeAutoScreenThreshold("tool_review", closeGapObs, stepped, false).threshold;
  }
  expect(stepped).toBe(0.21);
});

test("DecisionScreenCalibrationStore persists thresholds, enforces shadow concurrency, prunes window, and resets", () => {
  env = freshStoresEnv("md-cal-store-");
  const store = new DecisionScreenCalibrationStore(env.store.db);

  // Without a Stage-2 model, falls back to static default regardless of observations.
  expect(store.resolveThreshold("vendor/dec-1", "monitor_check", { hasSecondLook: false })).toMatchObject({
    threshold: 0.4,
    source: "default",
    manualOverride: false
  });

  // Warmup starts at 0.15 and still allows bounded shadow audits in [min, warmupThreshold)
  // so conservative models scoring 0.10..0.14 acquire initial labels instead of stalling.
  const warming = store.resolveThreshold("vendor/dec-1", "monitor_check", { hasSecondLook: true });
  expect(warming).toMatchObject({ threshold: 0.15, source: "warmup", samples: 0 });
  const warmupSlot = store.tryStartShadowAudit("vendor/dec-1", "monitor_check", 0.12, warming, () => 0.01);
  expect(warmupSlot).not.toBeNull();
  store.releaseShadowSlot("monitor_check", warmupSlot!.controller);
  // Scores below policy.min (0.10) do not schedule shadow audits.
  expect(store.tryStartShadowAudit("vendor/dec-1", "monitor_check", 0.05, warming, () => 0.01)).toBeNull();

  // Feed 160 observations -> sliding window pruned to 150, auto threshold converges.
  for (let i = 0; i < 140; i++) {
    store.recordObservation({ modelId: "vendor/dec-1", task: "monitor_check", probability: 0.35, positive: false, source: "escalated" });
  }
  for (let i = 0; i < 20; i++) {
    store.recordObservation({ modelId: "vendor/dec-1", task: "monitor_check", probability: 0.72, positive: true, source: "escalated" });
  }
  const map = store.listCalibration(["vendor/dec-1"]);
  expect(map["vendor/dec-1"]!.monitorCheck.samples).toBe(150);
  expect(map["vendor/dec-1"]!.monitorCheck.positives).toBe(20);

  const auto = store.resolveThreshold("vendor/dec-1", "monitor_check", { hasSecondLook: true });
  expect(auto.source).toBe("auto");
  expect(auto.threshold).toBeGreaterThanOrEqual(0.36);

  // Bounded shadow audit concurrency: max 1 in-flight per task, and busy-slot skips
  // are folded into the next sample's admission-adjusted IPW weight.
  const slot1 = store.tryStartShadowAudit("vendor/dec-1", "monitor_check", 0.25, auto, () => 0.01);
  expect(slot1).not.toBeNull();
  expect(slot1!.weight).toBe(10);
  // 8 eligible calls arrive while the shadow slot is busy (free=3 including warmupSlot/slot1/slot2, busy=8 -> rate=3/11, weight=10*11/3=36.67).
  for (let i = 0; i < 8; i++) {
    expect(store.tryStartShadowAudit("vendor/dec-1", "monitor_check", 0.25, auto, () => 0.01)).toBeNull();
  }
  store.releaseShadowSlot("monitor_check", slot1!.controller);
  const slot2 = store.tryStartShadowAudit("vendor/dec-1", "monitor_check", 0.25, auto, () => 0.01);
  expect(slot2).not.toBeNull();
  expect(slot2!.weight).toBe(36.67);
  store.releaseShadowSlot("monitor_check", slot2!.controller);

  // Batch shadow selection gives exact uniform inclusion probability & IPW weight across all K items.
  const toolWarm = store.resolveThreshold("vendor/dec-batch", "tool_review", { hasSecondLook: true });
  const batch25 = Array.from({ length: 25 }, (_, i) => ({
    id: `c${i}`,
    modelId: "vendor/dec-batch",
    probability: 0.04,
    resolved: toolWarm
  }));
  const batchPick = store.tryStartBatchShadowAudit("tool_review", batch25, () => 0.99);
  expect(batchPick).not.toBeNull();
  expect(batchPick!.item.id).toBe("c24");
  expect(batchPick!.weight).toBe(25);
  store.releaseShadowSlot("tool_review", batchPick!.controller);

  // Reset clears observations, aborts matching in-flight shadow audits, and rejects stale pre-reset observations.
  const preResetGen = auto.generation;
  const pendingShadow = store.tryStartShadowAudit("vendor/dec-1", "monitor_check", 0.25, auto, () => 0.01);
  expect(pendingShadow).not.toBeNull();
  store.reset("vendor/dec-1", "monitor_check");
  expect(pendingShadow!.controller.signal.aborted).toBe(true);
  // Stale completion carrying the pre-reset generation must be ignored.
  expect(store.recordObservation({
    modelId: "vendor/dec-1",
    task: "monitor_check",
    probability: 0.25,
    positive: true,
    source: "escalated",
    expectedGeneration: preResetGen
  })).toBeNull();
  expect(store.resolveThreshold("vendor/dec-1", "monitor_check", { hasSecondLook: true })).toMatchObject({
    threshold: 0.15,
    source: "warmup",
    samples: 0
  });

  // Shutdown aborts any remaining active shadow audit cleanly.
  const activeBeforeShutdown = store.tryStartBatchShadowAudit("tool_review", batch25, () => 0.99);
  expect(activeBeforeShutdown).not.toBeNull();
  store.shutdown();
  expect(activeBeforeShutdown!.controller.signal.aborted).toBe(true);
});

test("reviewCommandMonitor uses adaptive threshold, records Stage-2 verdicts, and runs background shadow audits", async () => {
  env = freshStoresEnv("md-mon-cal-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const calibration = new DecisionScreenCalibrationStore(env.store.db);

  // Seed 15 warmup observations under provider-qualified key "gw/vendor/judge-a".
  for (let i = 0; i < 12; i++) {
    calibration.recordObservation({ modelId: "gw/vendor/judge-a", task: "monitor_check", probability: 0.45, positive: false, source: "escalated" });
  }
  for (let i = 0; i < 3; i++) {
    calibration.recordObservation({ modelId: "gw/vendor/judge-a", task: "monitor_check", probability: 0.75, positive: true, source: "escalated" });
  }
  const before = calibration.resolveThreshold("gw/vendor/judge-a", "monitor_check", { hasSecondLook: true });
  expect(before.source).toBe("auto");
  expect(before.threshold).toBeGreaterThanOrEqual(0.46);

  // Below auto threshold (0.24 < ~0.48): returns null immediately, runs background shadow audit that catches an FN,
  // records a shadow observation, and immediately drops the auto threshold below 0.24.
  const shadowJudge = chatCandidate(['{"warn": true, "reason": "Hidden bug caught by shadow audit."}']);
  const warning = await reviewCommandMonitor(sampleMonitorInput(thread.id), {
    agentStore: env.agentStore,
    calibration,
    shadowAuditRandom: () => 0.01,
    models: () => ({
      screen: [decisionCandidate("vendor/judge-a", 0.24)],
      secondLook: [shadowJudge]
    })
  });
  expect(warning).toBeNull();

  await waitFor(() => calibration.listCalibration(["gw/vendor/judge-a"])["gw/vendor/judge-a"]!.monitorCheck.shadows === 1);
  const afterShadow = calibration.resolveThreshold("gw/vendor/judge-a", "monitor_check", { hasSecondLook: true });
  expect(afterShadow.threshold).toBeLessThanOrEqual(0.24);

  // Activity recorded both the screen metadata (threshold + thresholdSource) and the shadow_audit stage.
  const calls = llmCallDetails(env.store, 20).filter((row) => row.purpose === MONITOR_CHECK_PURPOSE);
  expect(calls.some((c) => (c.metadata as Record<string, unknown>)?.stage === "screen" && (c.metadata as Record<string, unknown>)?.thresholdSource === "auto")).toBe(true);
  expect(calls.some((c) => (c.metadata as Record<string, unknown>)?.stage === "shadow_audit")).toBe(true);
  calibration.shutdown();
});

test("tool-review records escalated Stage-2 verdicts, skips unavailable outcomes, and runs shadow audits", async () => {
  env = freshStoresEnv("md-tool-cal-");
  const calibration = new DecisionScreenCalibrationStore(env.store.db);

  // Seed 15 warmup samples for tool_review under provider-qualified key "gw/vendor/tool-dec" (negatives 0.18, positives 0.35 -> auto ~0.20).
  for (let i = 0; i < 12; i++) {
    calibration.recordObservation({ modelId: "gw/vendor/tool-dec", task: "tool_review", probability: 0.18, positive: false, source: "escalated" });
  }
  for (let i = 0; i < 3; i++) {
    calibration.recordObservation({ modelId: "gw/vendor/tool-dec", task: "tool_review", probability: 0.35, positive: true, source: "escalated" });
  }
  const initial = calibration.resolveThreshold("gw/vendor/tool-dec", "tool_review", { hasSecondLook: true });
  expect(initial.source).toBe("auto");
  expect(initial.threshold).toBeGreaterThanOrEqual(0.19);

  // Another provider with the exact same bare model id stays isolated in fresh warmup (0.05) and escalates 0.12.
  const otherProviderVerdicts = await reviewCalls(
    { threadId: "thr_1", calls: [sampleToolCall("tc_other_provider")], ownModel: null },
    {
      calibration,
      screen: [decisionCandidate("vendor/tool-dec", 0.12, "gw-b")],
      secondLook: [chatCandidate(['{"hold": true, "reason": "Held on separate provider calibration."}'])]
    }
  );
  expect(otherProviderVerdicts.get("tc_other_provider")?.held).toBe(true);
  expect(calibration.listCalibration(["gw-b/vendor/tool-dec"])["gw-b/vendor/tool-dec"]!.toolReview.samples).toBe(1);

  // Unavailable Stage-2 verdict (error) must NOT pollute calibration observations.
  const beforeCount = calibration.listCalibration(["gw/vendor/tool-dec"])["gw/vendor/tool-dec"]!.toolReview.samples;
  const failedVerdicts = await reviewCalls(
    { threadId: "thr_1", calls: [sampleToolCall("tc_fail")], ownModel: null },
    {
      calibration,
      screen: [decisionCandidate("vendor/tool-dec", 0.9)],
      secondLook: [chatCandidate([new Error("upstream 500")])]
    }
  );
  expect(failedVerdicts.get("tc_fail")?.held).toBe(true);
  expect(calibration.listCalibration(["gw/vendor/tool-dec"])["gw/vendor/tool-dec"]!.toolReview.samples).toBe(beforeCount);

  // Below auto threshold (0.08 < ~0.20) -> allowed immediately, background shadow audit records a held FN and lowers threshold.
  const shadowVerdicts = await reviewCalls(
    { threadId: "thr_1", calls: [sampleToolCall("tc_shadow")], ownModel: null },
    {
      calibration,
      shadowAuditRandom: () => 0.01,
      screen: [decisionCandidate("vendor/tool-dec", 0.08)],
      secondLook: [chatCandidate(['{"hold": true, "reason": "Destructive delete caught by shadow audit."}'])]
    }
  );
  expect(shadowVerdicts.get("tc_shadow")).toEqual({ held: false });
  await waitFor(() => calibration.listCalibration(["gw/vendor/tool-dec"])["gw/vendor/tool-dec"]!.toolReview.shadows === 1);
  const afterShadow = calibration.resolveThreshold("gw/vendor/tool-dec", "tool_review", { hasSecondLook: true });
  expect(afterShadow.threshold).toBeLessThanOrEqual(0.08);
  // Shadow holds must not be recorded as real `verdict: "held"` in Activity.
  const toolCalls = llmCallDetails(env.store, 20).filter((row) => row.purpose === "tool_review");
  expect(toolCalls.some((c) => (c.metadata as Record<string, unknown>)?.stage === "shadow_audit" && (c.metadata as Record<string, unknown>)?.verdict === "shadow_held")).toBe(true);
  expect(toolCalls.some((c) => (c.metadata as Record<string, unknown>)?.stage === "shadow_audit" && (c.metadata as Record<string, unknown>)?.verdict === "held")).toBe(false);

  // Stopped steps must not schedule background shadow audits or call context.full().
  const stopController = new AbortController();
  let fullCalled = false;
  const abortedShadowCall: ReviewedCall = {
    call: { toolCallId: "tc_aborted_shadow", toolName: "bash", args: { command: "rm -rf /tmp/x" } },
    context: {
      trimmed: "Tool: bash",
      full: async () => { fullCalled = true; return "full"; }
    }
  };
  const abortedScreen: JudgementCandidate = {
    kind: "decision",
    baseURL: "https://gw.example/v1",
    apiKey: "sk-gw",
    model: "vendor/tool-dec",
    recorder: recorder("vendor/tool-dec"),
    fetch: async () => {
      stopController.abort();
      return Response.json({
        id: "gen-abort",
        model: "vendor/tool-dec",
        answers: {
          status: { type: "choice", choice: "no", probabilities: { yes: 0.05, no: 0.95 } },
          call_1: { type: "choice", choice: "no", probabilities: { yes: 0.05, no: 0.95 } }
        },
        usage: { input_tokens: 10, output_tokens: 1 }
      });
    }
  };
  const shadowCallsBefore = llmCallDetails(env.store, 40)
    .filter((row) => row.purpose === "tool_review" && (row.metadata as Record<string, unknown>)?.stage === "shadow_audit").length;
  await reviewCalls(
    { threadId: "thr_1", calls: [abortedShadowCall], ownModel: null, signal: stopController.signal },
    {
      calibration,
      shadowAuditRandom: () => 0.01,
      screen: [abortedScreen],
      secondLook: [chatCandidate(['{"hold": false, "reason": "ok"}'])]
    }
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  const shadowCallsAfter = llmCallDetails(env.store, 40)
    .filter((row) => row.purpose === "tool_review" && (row.metadata as Record<string, unknown>)?.stage === "shadow_audit").length;
  expect(fullCalled).toBe(false);
  expect(shadowCallsAfter).toBe(shadowCallsBefore);

  // Fresh model in warmup scoring 0.04 (between min 0.03 and warmupThreshold 0.05) still acquires shadow labels.
  const freshVerdicts = await reviewCalls(
    { threadId: "thr_1", calls: [sampleToolCall("tc_warmup_shadow")], ownModel: null },
    {
      calibration,
      shadowAuditRandom: () => 0.01,
      screen: [decisionCandidate("vendor/tool-fresh", 0.04)],
      secondLook: [chatCandidate(['{"hold": false, "reason": "Safe build cleanup."}'])]
    }
  );
  expect(freshVerdicts.get("tc_warmup_shadow")).toEqual({ held: false });
  await waitFor(() => calibration.listCalibration(["gw/vendor/tool-fresh"])["gw/vendor/tool-fresh"]!.toolReview.samples === 1);
  expect(calibration.listCalibration(["gw/vendor/tool-fresh"])["gw/vendor/tool-fresh"]!.toolReview.shadows).toBe(1);
  calibration.shutdown();
});

test("calibration routes expose and reset per-model thresholds", async () => {
  env = freshStoresEnv("md-cal-routes-");
  const calibration = new DecisionScreenCalibrationStore(env.store.db);
  calibration.recordObservation({ modelId: "vendor/dec-1", task: "monitor_check", probability: 0.25, positive: false, source: "escalated" });

  const app = new Hono();
  mountSettingsRoutes(app, { store: env.store, decisionCalibration: calibration });

  const getRes = await app.request(API_ROUTES.settingsDecisionCalibration);
  expect(getRes.status).toBe(200);
  const getJson = await getRes.json() as {
    ok: true;
    models: Record<string, { monitorCheck: { samples: number } }>;
    secondLook: { monitorCheck: boolean; toolReview: boolean };
  };
  expect(getJson.ok).toBe(true);
  expect(getJson.models["vendor/dec-1"]?.monitorCheck.samples).toBe(1);
  expect(typeof getJson.secondLook.monitorCheck).toBe("boolean");
  expect(typeof getJson.secondLook.toolReview).toBe("boolean");

  const resetRes = await app.request(API_ROUTES.settingsDecisionCalibrationReset, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ modelId: "vendor/dec-1" })
  });
  expect(resetRes.status).toBe(200);
  const resetJson = await resetRes.json() as { ok: true; models: Record<string, { monitorCheck: { samples: number } }> };
  expect(resetJson.ok).toBe(true);
  expect(resetJson.models["vendor/dec-1"]?.monitorCheck.samples).toBe(0);

  const badRes = await app.request(API_ROUTES.settingsDecisionCalibrationReset, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ modelId: "vendor/dec-1", task: "unknown" })
  });
  expect(badRes.status).toBe(400);
});
