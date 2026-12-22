import { expect, test } from "bun:test";
import { act } from "react";
import { EditModelPanel } from "@/routes/settings/EditModelPanel";
import type { ModelForm } from "@/routes/settings/provider-form";
import type { DecisionScreenCalibrationModelDto, DecisionScreenSecondLookAvailability } from "@shared/api-contracts";
import type { ProviderType } from "@shared/settings";
import { mount, typeInto } from "../helpers/mount.js";

// Editing one model: its protocol (a custom provider's only), its image
// input and reasoning, each said in a line; Save hands the draft over to be
// saved, Cancel hands nothing, and Save is off while nothing has changed.

const MODEL: ModelForm = { id: "row-1", modelId: "anthropic/claude-opus-5-5", input: ["text", "image"], supportsReasoning: true, protocol: "responses", kind: "chat" };

let saved: ModelForm[] = [];
function render(
  providerType: ProviderType,
  model: ModelForm = MODEL,
  declared?: { image?: boolean; reasoning?: boolean },
  extra: {
    suggestedContextWindow?: number;
    globalCompressionThreshold?: number;
    decisionCalibration?: DecisionScreenCalibrationModelDto | null;
    hasSecondLook?: DecisionScreenSecondLookAvailability;
    onResetCalibration?: (modelId: string) => Promise<void>;
  } = {}
) {
  saved = [];
  mount(
    <EditModelPanel
      model={model}
      providerType={providerType}
      providerName="proxy"
      declared={declared}
      suggestedContextWindow={extra.suggestedContextWindow}
      globalCompressionThreshold={extra.globalCompressionThreshold}
      decisionCalibration={extra.decisionCalibration}
      hasSecondLook={extra.hasSecondLook}
      onResetCalibration={extra.onResetCalibration}
      locked={false}
      onCancel={() => {}}
      onSave={async (next) => { saved.push(next); }}
    />
  );
}

const dialog = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
const switchFor = (label: string) => dialog().querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
const button = (text: string) => Array.from(dialog().querySelectorAll("button")).find((el) => el.textContent?.trim() === text)!;
const click = (el: HTMLElement) => act(() => el.click());

test("values from the provider's list say so; changed by hand, a button puts them back", () => {
  render("custom", { ...MODEL, input: ["text"] }, { image: false });
  expect(dialog().querySelector("[data-cap-note]")?.textContent).toBe("From proxy's model list");
  click(switchFor("Image input"));
  const reset = dialog().querySelector<HTMLButtonElement>("button[data-cap-reset]")!;
  expect(reset.textContent).toBe("Use proxy's values");
  click(reset);
  expect(switchFor("Image input").getAttribute("aria-checked")).toBe("false");
  expect(dialog().querySelector("[data-cap-note]")).not.toBeNull();
});

test("Cache lifetime is omitted from the model editor", () => {
  render("custom", { ...MODEL, modelId: "claude-sonnet-5-5", protocol: "messages" });
  expect(dialog().querySelector('input[aria-label="Cache lifetime"]') === null).toBe(true);
});

const contextWindowInput = () => dialog().querySelector<HTMLInputElement>('input[aria-label="Context window"]');

test("native chat models show Context window with live effective threshold, one-click suggestion, and validation", async () => {
  render("openai", { ...MODEL, modelId: "gpt-test-1" }, undefined, {
    suggestedContextWindow: 128_000,
    globalCompressionThreshold: 450_000
  });
  expect(dialog().querySelector("[data-context-window-summary]")?.textContent).toBe(
    "Blank uses global threshold (450,000)."
  );
  const suggestion = dialog().querySelector("[data-context-window-suggestion]");
  expect(suggestion?.textContent).toContain("128,000");
  expect(suggestion?.textContent).toContain("proxy's model list");

  // Clicking Use fills the field and updates the live compaction preview.
  click(button("Use"));
  expect(contextWindowInput()?.value).toBe("128000");
  expect(dialog().querySelector("[data-context-window-summary]")?.textContent).toBe(
    "Compacts at 115,200 tokens (90% of window)."
  );
  expect(dialog().querySelector("[data-context-window-note]")?.textContent).toBe("From proxy's model list");
  expect(button("Save").disabled).toBe(false);

  // Larger windows are capped by the global compression threshold.
  typeInto(contextWindowInput()!, "1,000,000");
  expect(dialog().querySelector("[data-context-window-summary]")?.textContent).toBe(
    "Compacts at 450,000 tokens (capped by global threshold)."
  );

  // Out-of-range values block Save.
  typeInto(contextWindowInput()!, "9999");
  expect(dialog().textContent).toContain("Enter a whole number from 10,000 to 100,000,000 tokens.");
  expect(button("Save").disabled).toBe(true);

  // Clearing an originally unset value restores clean state.
  typeInto(contextWindowInput()!, "");
  expect(button("Save").disabled).toBe(true);
});

test("Context window is hidden for ACP, decision, and embedding models", () => {
  render("acp", { ...MODEL, modelId: "gemini-3-pro" }, undefined, { suggestedContextWindow: 1_000_000 });
  expect(contextWindowInput()).toBeNull();

  render("custom", { ...MODEL, kind: "decision" }, undefined, { suggestedContextWindow: 128_000 });
  expect(contextWindowInput()).toBeNull();

  render("openai", { ...MODEL, kind: "embedding" }, undefined, { suggestedContextWindow: 128_000 });
  expect(contextWindowInput()).toBeNull();
});

test("decision models show compact read-only Auto calibration with Reset and no manual threshold inputs", async () => {
  const resets: string[] = [];
  const cal: DecisionScreenCalibrationModelDto = {
    monitorCheck: {
      threshold: 0.2,
      samples: 42,
      positives: 6,
      shadows: 4,
      warmupTarget: 15,
      warmupThreshold: 0.15,
      fallbackThreshold: 0.4,
      updatedAt: "2026-12-17T00:00:00.000Z"
    },
    toolReview: {
      threshold: 0.05,
      samples: 6,
      positives: 0,
      shadows: 0,
      warmupTarget: 15,
      warmupThreshold: 0.05,
      fallbackThreshold: 0.1,
      updatedAt: "2026-12-17T00:00:00.000Z"
    }
  };

  render(
    "custom",
    { ...MODEL, modelId: "google/gemini-decision-2", kind: "decision" },
    undefined,
    {
      decisionCalibration: cal,
      hasSecondLook: { monitorCheck: true, toolReview: true },
      onResetCalibration: async (modelId) => { resets.push(modelId); }
    }
  );

  expect(dialog().querySelector('[data-slot="screen-thresholds"]') !== null).toBe(true);
  expect(dialog().textContent).toContain("Auto calibration");
  expect(dialog().textContent).toContain("Auto · 0.20");
  expect(dialog().textContent).toContain("42 checks");
  expect(dialog().textContent).toContain("Warming up · 0.05");
  expect(dialog().textContent).toContain("6/15 checks");
  expect(dialog().querySelector('input[aria-label="Monitor check threshold"]') === null).toBe(true);
  expect(dialog().querySelector('input[aria-label="Tool review threshold"]') === null).toBe(true);

  // Reset calls onResetCalibration with the modelId.
  const resetBtn = dialog().querySelector<HTMLButtonElement>("button[data-screen-calibration-reset]")!;
  expect(resetBtn.textContent).toContain("Reset");
  await act(async () => { resetBtn.click(); });
  expect(resets).toEqual(["google/gemini-decision-2"]);
});

test("Auto calibration reflects per-task second-look availability independently", () => {
  render(
    "custom",
    { ...MODEL, id: "row-dec-split", modelId: "vendor/dec-split", kind: "decision" },
    undefined,
    {
      decisionCalibration: null,
      hasSecondLook: { monitorCheck: true, toolReview: false }
    }
  );
  const monitorRow = dialog().querySelector('[data-screen-threshold-row="monitorCheck"]')!;
  const toolRow = dialog().querySelector('[data-screen-threshold-row="toolReview"]')!;
  expect(monitorRow.textContent).toContain("Warming up · 0.15");
  expect(monitorRow.textContent).toContain("0/15 checks");
  expect(toolRow.textContent).toContain("Default · 0.10");
  expect(toolRow.textContent).toContain("No Judgement LLM");
});

test("Auto calibration is hidden for chat and embedding models", () => {
  render("custom", { ...MODEL, id: "row-chat", kind: "chat" });
  expect(dialog().querySelector('[data-slot="screen-thresholds"]') === null).toBe(true);
});

test("Cindy chat models show concrete protocol options without Auto and save overrides; non-chat Cindy models hide Protocol", async () => {
  saved = [];
  mount(
    <EditModelPanel
      model={{ ...MODEL, id: "row-cindy", modelId: "deepseek-chat", protocol: "chat", kind: "chat" }}
      providerType="cindy"
      providerName="cindy"
      declared={undefined}
      detectedProtocol="chat"
      locked={false}
      onCancel={() => {}}
      onSave={async (next) => { saved.push(next); }}
    />
  );
  const group = dialog().querySelector<HTMLElement>('[aria-label="Protocol"]');
  expect(group !== null).toBe(true);
  const optionLabels = Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]')).map((el) =>
    el.querySelector("span")?.textContent?.trim()
  );
  expect(optionLabels).toEqual(["Responses", "Chat Completions", "Messages"]);
  const radioByLabel = (label: string) =>
    Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (el) => el.querySelector("span")?.textContent?.trim() === label
    )!;
  expect(radioByLabel("Chat Completions").getAttribute("aria-checked")).toBe("true");
  expect(dialog().querySelector("[data-protocol-note]") === null).toBe(true);
  expect(button("Save").disabled).toBe(true);

  click(radioByLabel("Responses"));
  expect(radioByLabel("Responses").getAttribute("aria-checked")).toBe("true");
  expect(dialog().querySelector("[data-protocol-note]")?.textContent).toBe("Cindy default: Chat Completions");
  expect(button("Save").disabled).toBe(false);
  await act(async () => { button("Save").click(); });
  expect(saved).toHaveLength(1);
  expect(saved[0]?.protocol).toBe("responses");
});

test("non-chat Cindy models hide Protocol", () => {
  render("cindy", { ...MODEL, id: "row-cindy-dec", modelId: "vendor/dec", protocol: "chat", kind: "decision" });
  expect(dialog().querySelector('[aria-label="Protocol"]') === null).toBe(true);
});
