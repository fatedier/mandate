import { expect, test } from "bun:test";
import { modelRoutingUses, routingUseLabel } from "@/routes/settings/provider-display";
import type { SettingsConfigResponse } from "@shared/settings";

function routing(overrides: {
  manager?: string; worker?: string; personal?: string; dream?: string; fast?: string; extraction?: string;
  managerFallbacks?: string[]; workerFallbacks?: string[]; personalFallbacks?: string[]; dreamFallbacks?: string[]; fastFallbacks?: string[]; extractionFallbacks?: string[];
} = {}): SettingsConfigResponse {
  const selection = (model: string) => ({ model, reasoningEffort: "provider-default" });
  return {
    models: {
      default: { model: "proxy/model-a", reasoningEffort: "provider-default", modelFallbacks: [selection("proxy/model-b")] },
      providers: {}
    },
    agent: {
      modelOverrides: {
        manager: overrides.manager !== undefined, worker: overrides.worker !== undefined, personal: overrides.personal !== undefined,
        dream: overrides.dream !== undefined, fast: overrides.fast !== undefined, extraction: overrides.extraction !== undefined
      },
      managerModel: selection(overrides.manager ?? "proxy/model-a"),
      managerModelFallbacks: (overrides.managerFallbacks ?? []).map(selection),
      workerModel: selection(overrides.worker ?? "proxy/model-a"),
      workerModelFallbacks: (overrides.workerFallbacks ?? []).map(selection),
      personalModel: selection(overrides.personal ?? "proxy/model-a"),
      personalModelFallbacks: (overrides.personalFallbacks ?? []).map(selection),
      dreamModel: selection(overrides.dream ?? "proxy/model-a"),
      dreamModelFallbacks: (overrides.dreamFallbacks ?? []).map(selection),
      fastModel: selection(overrides.fast ?? "proxy/model-a"),
      fastModelFallbacks: (overrides.fastFallbacks ?? []).map(selection),
      extractionModel: selection(overrides.extraction ?? "proxy/model-a"),
      extractionModelFallbacks: (overrides.extractionFallbacks ?? []).map(selection)
    }
  } as unknown as SettingsConfigResponse;
}

test("a model on the personal agent's own route is tagged so, and its fallbacks count as fallbacks", () => {
  const own = routing({ personal: "proxy/model-e", personalFallbacks: ["proxy/model-f"], fast: "proxy/model-fast" });
  expect(modelRoutingUses(own, "proxy/model-e")).toEqual(["personal"]);
  expect(modelRoutingUses(own, "proxy/model-f")).toEqual(["fallback"]);
  expect(modelRoutingUses(own, "proxy/model-fast")).toEqual(["fast"]);
  expect(routingUseLabel("personal", "tag")).toBe("Personal agent");
  expect(routingUseLabel("personal", "subline")).toBe("Personal agent");
  expect(routingUseLabel("fast", "tag")).toBe("Fast tasks");
  expect(routingUseLabel("fast", "subline")).toBe("fast tasks");
  // Off, its saved selection uses nothing.
  expect(modelRoutingUses(routing(), "proxy/model-e")).toEqual([]);
});
