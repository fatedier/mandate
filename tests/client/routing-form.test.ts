import { describe, expect, test } from "bun:test";
import {
  adaptStepForModel,
  buildWorkerRoutePatch,
  buildManagerRoutePatch,
  buildPersonalRoutePatch,
  buildFastRoutePatch,
  buildAgentRoutePatch,
  buildJudgementLlmRoutePatch,
  buildRestoreAllOverridesPatch,
  deriveAgentRoute,
  deriveFastRoute,
  deriveJudgementLlmRoute,
  derivePersonalRoute,
  deriveWorkerRoute,
  deriveManagerRoute,
  modelRefOptions,
  resolveJudgementFollowFastSteps,
  stepTakesTier,
  tierKept,
  toolReviewAvailable
} from "@/routes/settings/routing-form";
import type { SettingsConfigResponse } from "@shared/settings";

/** Only the fields the routing functions read; cast keeps the fixture small. */
const config = {
  ok: true,
  models: {
    default: {
      model: "anthropic/claude-sonnet-4-5",
      reasoningEffort: "high",
      modelFallbacks: [{ model: "openai/gpt-5.5", reasoningEffort: "provider-default" }]
    },
    providers: {
      anthropic: {
        models: [{ id: "claude-sonnet-4-5", input: ["text"] }, { id: "claude-haiku-4-5", input: ["text"] }]
      },
      openai: {
        models: [{ id: "gpt-5.5", input: ["text"] }]
      }
    }
  },
  agent: {
    modelOverrides: { manager: true, worker: false },
    managerModel: { model: "openai/gpt-5.5", reasoningEffort: "medium" },
    managerModelFallbacks: [{ model: "anthropic/claude-haiku-4-5", reasoningEffort: "provider-default" }],
    workerModel: { model: "anthropic/claude-sonnet-4-5", reasoningEffort: "provider-default" },
    workerModelFallbacks: [],
    personalModel: { model: "anthropic/claude-haiku-4-5", reasoningEffort: "low" },
    personalModelFallbacks: [{ model: "openai/gpt-5.5", reasoningEffort: "provider-default" }],
    dreamModel: { model: "openai/gpt-5.5", reasoningEffort: "provider-default" },
    dreamModelFallbacks: [],
    fastModel: { model: "anthropic/claude-haiku-4-5", reasoningEffort: "medium" },
    fastModelFallbacks: [{ model: "anthropic/claude-sonnet-4-5", reasoningEffort: "provider-default" }]
  }
} as unknown as SettingsConfigResponse;

test("each route reads its own override, selection and fallbacks", () => {
  const agent = config.agent;
  expect(deriveManagerRoute(config)).toEqual({
    override: true, selection: agent.managerModel, fallbacks: agent.managerModelFallbacks
  });
  expect(deriveWorkerRoute(config)).toEqual({
    override: false, selection: agent.workerModel, fallbacks: []
  });
  expect(derivePersonalRoute(config)).toEqual({
    override: false, selection: agent.personalModel, fallbacks: agent.personalModelFallbacks
  });
  expect(deriveAgentRoute(config, "dream")).toEqual({
    override: false, selection: agent.dreamModel, fallbacks: []
  });
  expect(deriveAgentRoute(config, "fast")).toEqual({
    override: false, selection: agent.fastModel!, fallbacks: agent.fastModelFallbacks!
  });
});

test("route patches save the selected chain and clear both fields when disabled", () => {
  const selection = { model: "openai/gpt-5.5", reasoningEffort: "high" as const };
  const fallbacks = [{ model: "anthropic/claude-haiku-4-5", reasoningEffort: "low" as const }];
  const form = { override: true, selection, fallbacks };

  expect(buildManagerRoutePatch(form)).toEqual({ agent: { managerModel: selection, managerModelFallbacks: fallbacks } });
  expect(buildWorkerRoutePatch({ ...form, fallbacks: [] })).toEqual({ agent: { workerModel: selection, workerModelFallbacks: [] } });
  expect(buildPersonalRoutePatch({ ...form, override: false })).toEqual({ agent: { personalModel: null, personalModelFallbacks: null } });
  expect(buildAgentRoutePatch("dream", form)).toEqual({ agent: { dreamModel: selection, dreamModelFallbacks: fallbacks } });
  expect(buildAgentRoutePatch("fast", form)).toEqual({ agent: { fastModel: selection, fastModelFallbacks: fallbacks } });
});

describe("modelRefOptions", () => {
  test("a current ref missing from providers is still offered, first", () => {
    const options = modelRefOptions(config, "removed/legacy-model");
    expect(options[0]).toEqual({ value: "removed/legacy-model", label: "removed/legacy-model" });
    expect(options).toHaveLength(4);
  });

});

describe("route chains", () => {
  test("a step takes a tier on OpenAI, a ChatGPT plan, Gemini and a custom provider's Responses and Chat models; not on Messages or Kilo, nor a decision model", () => {
    const config = {
      models: {
        providers: {
          direct: { type: "openai", models: [{ id: "gpt-5.5" }] },
          g: { type: "google", models: [{ id: "gemini-3-flash" }] },
          proxy: { type: "custom", models: [{ id: "a" }, { id: "b", protocol: "chat" }, { id: "c", protocol: "messages" }, { id: "d", kind: "decision" }] },
          kilo: { type: "kilo", models: [{ id: "x-ai/grok-4.7" }] },
          codex: { type: "codex", models: [{ id: "gpt-5.5" }] }
        }
      }
    } as unknown as SettingsConfigResponse;
    const takes = (ref: string) => stepTakesTier(config, ref);
    expect(["direct/gpt-5.5", "codex/gpt-5.5", "g/gemini-3-flash", "proxy/a", "proxy/b", "proxy/unlisted"].map(takes)).toEqual([true, true, true, true, true, true]);
    expect(["proxy/c", "kilo/x-ai/grok-4.7", "gone/model", ""].map(takes)).toEqual([false, false, false, false]);
    // Ultrafast is OpenAI's own: a step moved elsewhere leaves it, a tier the new provider has stays.
    const ultra = { model: "proxy/a", reasoningEffort: "provider-default" as const, serviceTier: "ultrafast" as const };
    expect([tierKept(config, ultra), tierKept(config, { ...ultra, model: "codex/gpt-5.5" }), tierKept(config, { ...ultra, model: "proxy/a", serviceTier: "flex" })]).toEqual([
      { model: "proxy/a", reasoningEffort: "provider-default" },
      { model: "codex/gpt-5.5", reasoningEffort: "provider-default", serviceTier: "ultrafast" },
      { model: "proxy/a", reasoningEffort: "provider-default", serviceTier: "flex" }
    ]);
    // A decision model answers on the Decisions API, which has no tier.
    expect(takes("proxy/d")).toBe(false);
  });

  test("Fast tasks, Judgement LLM 3-mode form, effort auto-fix, and Restore all patch work together", () => {
    const cfg = {
      ok: true,
      models: {
        default: { model: "openai/gpt-5.5", reasoningEffort: "high", modelFallbacks: [] },
        providers: {
          openai: {
            type: "openai",
            models: [
              { id: "gpt-5.5", input: ["text"], supportsReasoning: true },
              { id: "gpt-4.1-mini", input: ["text"], supportsReasoning: false }
            ]
          },
          codexCli: {
            type: "acp",
            models: [{ id: "gpt-5.4", input: ["text"], supportsReasoning: true }]
          }
        }
      },
      agent: {
        modelOverrides: { fast: true, personal: true, page: false },
        fastModel: { model: "codexCli/gpt-5.4", reasoningEffort: "high" },
        fastModelFallbacks: [
          { model: "openai/gpt-5.5", reasoningEffort: "high" },
          { model: "openai/gpt-4.1-mini", reasoningEffort: "provider-default" }
        ],
        judgementLlmModel: { model: "", reasoningEffort: "provider-default" },
        judgementLlmModelFallbacks: [],
        judgementLlmFollowFast: true
      }
    } as unknown as SettingsConfigResponse;

    expect(deriveFastRoute(cfg)).toEqual({
      override: true,
      selection: { model: "codexCli/gpt-5.4", reasoningEffort: "high" },
      fallbacks: [
        { model: "openai/gpt-5.5", reasoningEffort: "high" },
        { model: "openai/gpt-4.1-mini", reasoningEffort: "provider-default" }
      ]
    });
    expect(buildFastRoutePatch({ override: false, selection: { model: "openai/gpt-5.5", reasoningEffort: "low" }, fallbacks: [] })).toEqual({
      agent: { fastModel: null, fastModelFallbacks: null }
    });
    expect(deriveJudgementLlmRoute(cfg)).toEqual({ mode: "follow-fast", steps: [] });
    expect(resolveJudgementFollowFastSteps(cfg)).toEqual([
      { model: "openai/gpt-5.5", reasoningEffort: "low" },
      { model: "openai/gpt-4.1-mini", reasoningEffort: "provider-default" }
    ]);
    expect(toolReviewAvailable(cfg)).toBe(true);
    expect(buildJudgementLlmRoutePatch({ mode: "follow-fast", steps: [] })).toEqual({
      agent: { judgementLlmFollowFast: true, judgementLlmModel: null, judgementLlmModelFallbacks: null }
    });
    expect(buildJudgementLlmRoutePatch({ mode: "off", steps: [] })).toEqual({
      agent: { judgementLlmFollowFast: false, judgementLlmModel: null, judgementLlmModelFallbacks: null }
    });

    const adapted = adaptStepForModel(
      cfg,
      { model: "openai/gpt-5.5", reasoningEffort: "xhigh", serviceTier: "ultrafast" },
      "openai/gpt-4.1-mini"
    );
    expect(adapted.step).toEqual({ model: "openai/gpt-4.1-mini", reasoningEffort: "provider-default", serviceTier: "ultrafast" });
    expect(adapted.notice).toContain("Effort cleared");

    expect(buildRestoreAllOverridesPatch(["personal", "fast"])).toEqual({
      agent: { personalModel: null, personalModelFallbacks: null, fastModel: null, fastModelFallbacks: null }
    });
  });

});
