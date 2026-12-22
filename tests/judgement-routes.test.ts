import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/server/config.js";
import {
  managerRequestCheckChain,
  managerStopCheckChain,
  memoryRepeatCheckChain,
  monitorCheckScreenChain,
  monitorCheckSecondLookChain,
  quickJudgementChain,
  quickJudgementLlmChain,
  toolReviewAvailable
} from "../src/server/config/model-resolution.js";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

// Quick judgements have two optional model slots and no switches:
//   - decisionModel (optional fast classifier)
//   - judgementLlmModel + judgementLlmModelFallbacks (optional non-ACP chat LLM)
// When either slot is configured, all quick-judgement checks run automatically;
// when both are unset, quick judgements are off and never inherit models.default.

type Raw = Record<string, unknown>;
const step = (model: string) => ({ model, reasoningEffort: "provider-default" });
const BASE = applySettingsConfigPatch({}, {
  models: {
    default: { model: "gw/deepseek/deepseek-flash", reasoningEffort: "medium", modelFallbacks: [step("gw/openai/gpt-6-luna")] },
    providers: {
      gw: {
        type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test",
        models: [
          { id: "vendor/judge-1", input: ["text"], kind: "decision" },
          { id: "deepseek/deepseek-flash", input: ["text"] },
          { id: "openai/gpt-6-luna", input: ["text"] }
        ]
      }
    }
  }
});

function load(raw: Raw) {
  const dir = tempDir("md-judgement-routes-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson(raw));
  return loadConfig(dir);
}
const withAgent = (agent: Raw, raw: Raw = BASE) => applySettingsConfigPatch(raw, { agent });
const refs = (chain: { modelRef: string }[]) => chain.map((r) => r.modelRef);

test("both slots set: Decision model leads, Judgement LLM and its fallbacks follow", () => {
  const config = load(withAgent({
    decisionModel: step("gw/vendor/judge-1"),
    judgementLlmModel: step("gw/deepseek/deepseek-flash"),
    judgementLlmModelFallbacks: [step("gw/openai/gpt-6-luna")]
  }));
  const expected = ["gw/vendor/judge-1", "gw/deepseek/deepseek-flash", "gw/openai/gpt-6-luna"];
  expect(refs(managerRequestCheckChain(config))).toEqual(expected);
  expect(refs(managerStopCheckChain(config))).toEqual(expected);
  expect(refs(memoryRepeatCheckChain(config))).toEqual(expected);
  expect(refs(monitorCheckScreenChain(config))).toEqual(expected);
  expect(refs(quickJudgementLlmChain(config))).toEqual(["gw/deepseek/deepseek-flash", "gw/openai/gpt-6-luna"]);
  expect(refs(monitorCheckSecondLookChain(config))).toEqual(["gw/deepseek/deepseek-flash", "gw/openai/gpt-6-luna"]);
  expect(quickJudgementChain(config).map((r) => r.kind)).toStrictEqual(["decision", undefined, undefined]);
});

test("Fast tasks tier resolves its own chain when set and falls back to default when unset", () => {
  const withFast = load(withAgent({
    fastModel: { model: "gw/openai/gpt-6-luna", reasoningEffort: "low" },
    fastModelFallbacks: [step("gw/deepseek/deepseek-flash")]
  }));
  expect(withFast.agent.fastRouteSet).toBe(true);
  expect(withFast.agent.fast.modelRef).toBe("gw/openai/gpt-6-luna");
  expect(withFast.agent.fastFallbacks.map((r) => r.modelRef)).toEqual(["gw/deepseek/deepseek-flash"]);

  const withoutFast = load(withAgent({}));
  expect(withoutFast.agent.fastRouteSet).toBe(false);
  expect(withoutFast.agent.fast.modelRef).toBe("gw/deepseek/deepseek-flash");
});

test("judgementLlmFollowFast derives non-ACP chat steps at low effort from Fast tasks and stays off by default", () => {
  // Existing configs without judgementLlmModel stay off.
  const offConfig = load(withAgent({
    fastModel: { model: "gw/openai/gpt-6-luna", reasoningEffort: "high" }
  }));
  expect(offConfig.agent.judgementLlmFollowFast).toBe(false);
  expect(quickJudgementLlmChain(offConfig)).toEqual([]);
  expect(toolReviewAvailable(offConfig)).toBe(false);

  // Follow Fast tasks filters out ACP models and lowers reasoning effort to low.
  const withAcpProvider = applySettingsConfigPatch(BASE, {
    models: {
      providers: {
        ...((BASE.models as Record<string, unknown>).providers as Record<string, unknown>),
        "cli-acp": {
          type: "acp",
          acp: { preset: "codex", command: "codex", args: ["app-server"] },
          models: [{ id: "gpt-5.4", input: ["text"], supportsReasoning: true }]
        }
      }
    }
  });
  const followConfig = load(withAgent({
    fastModel: { model: "cli-acp/gpt-5.4", reasoningEffort: "high" },
    fastModelFallbacks: [
      { model: "gw/openai/gpt-6-luna", reasoningEffort: "high" },
      { model: "gw/deepseek/deepseek-flash", reasoningEffort: "medium" }
    ],
    judgementLlmFollowFast: true
  }, withAcpProvider));
  expect(followConfig.agent.judgementLlmFollowFast).toBe(true);
  const chain = quickJudgementLlmChain(followConfig);
  expect(refs(chain)).toEqual(["gw/openai/gpt-6-luna", "gw/deepseek/deepseek-flash"]);
  expect(chain.map((r) => r.reasoningEffort)).toEqual(["low", "low"]);
  expect(toolReviewAvailable(followConfig)).toBe(true);

  // ACP-only Fast tasks leaves Judgement LLM empty so tool review stays unavailable.
  const acpOnlyFollow = load(withAgent({
    fastModel: { model: "cli-acp/gpt-5.4", reasoningEffort: "high" },
    fastModelFallbacks: [],
    judgementLlmFollowFast: true
  }, withAcpProvider));
  expect(acpOnlyFollow.agent.judgementLlmFollowFast).toBe(true);
  expect(quickJudgementLlmChain(acpOnlyFollow)).toEqual([]);
  expect(toolReviewAvailable(acpOnlyFollow)).toBe(false);
});
