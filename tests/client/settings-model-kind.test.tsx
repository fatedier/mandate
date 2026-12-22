import { expect, test } from "bun:test";
import { act, useState } from "react";
import { EditModelPanel } from "@/routes/settings/EditModelPanel";
import { ProviderModels } from "@/routes/settings/ProviderModels";
import type { ModelForm } from "@/routes/settings/provider-form";
import { embeddingModelRefOptions, modelMenuGroups, modelRefOptions } from "@/routes/settings/routing-form";
import type { ProviderType, SettingsConfigResponse } from "@shared/settings";
import { mount } from "../helpers/mount.js";

// A model's kind: a custom provider's model is a chat model or a decision
// model. A decision model hides what only chatting uses, carries a tag, and
// is offered only where decisions are made; a model an agent route uses
// cannot become one.

const CHAT: ModelForm = { id: "row-1", modelId: "vendor/judge-1", input: ["text", "image"], supportsReasoning: true, protocol: "responses", kind: "chat" };

const dialog = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
const group = (label: string) => dialog().querySelector<HTMLElement>(`[aria-label="${label}"]:not([role="radio"])`);
const kindRadios = () => Array.from(group("Kind")?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []);
const kindRadio = (name: string) => kindRadios().find((el) => el.textContent?.includes(name))!;
const has = (text: string) => dialog().textContent?.includes(text) ?? false;
const button = (text: string) => Array.from(dialog().querySelectorAll("button")).find((el) => el.textContent?.trim() === text)!;
const click = (el: HTMLElement) => act(() => el.click());
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

// ---- a model's settings ----

let saved: ModelForm[] = [];
function renderDialog(providerType: ProviderType, model: ModelForm = CHAT, kindBlocked: string | null = null) {
  saved = [];
  return mount(
    <EditModelPanel
      model={model}
      providerType={providerType}
      providerName="gw"
      declared={undefined}
      locked={false}
      kindBlocked={kindBlocked}
      onCancel={() => {}}
      onSave={async (next) => { saved.push(next); }}
    />
  );
}

// ---- the models list ----

const config = {
  models: {
    default: { model: "gw/chat-a", reasoningEffort: "provider-default", modelFallbacks: [] },
    providers: {
      gw: { type: "custom", models: [{ id: "chat-a", input: ["text"] }, { id: "judge", input: ["text"], kind: "decision" }, { id: "chat-b", input: ["text"] }] }
    }
  },
  agent: {
    modelOverrides: { manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, page: false },
    decisionModel: { model: "gw/judge", reasoningEffort: "provider-default" },
    judgementLlmModel: { model: "gw/chat-b", reasoningEffort: "provider-default" },
    judgementLlmModelFallbacks: []
  },
  memory: { embedding: { model: "" } }
} as unknown as SettingsConfigResponse;

const MODELS: ModelForm[] = [
  { id: "r1", modelId: "chat-a", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" },
  // Image input, reasoning and a protocol left from before it was marked: none of them shows.
  { id: "r2", modelId: "judge", input: ["text", "image"], supportsReasoning: true, protocol: "chat", kind: "decision" },
  { id: "r3", modelId: "chat-b", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" }
];

function Harness() {
  const [models, setModels] = useState(MODELS);
  return (
    <ProviderModels
      providerKey="gw"
      providerType="custom"
      models={models}
      config={config}
      catalog={{ models: [], source: "configured" }}
      locked={false}
      onRefreshCatalog={() => {}}
      onSaveModels={async (next) => { setModels(next); }}
    />
  );
}

const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-model-row="${id}"]`)!;
async function edit(host: HTMLElement, id: string) {
  act(() => row(host, id).querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await flush();
}

test("a model used by the default route or Judgement LLM cannot become a decision model", async () => {
  const { host } = mount(<Harness />);
  await edit(host, "chat-a");
  expect([kindRadio("Decision model").disabled, has("In use by Routing (default model). Change that first.")]).toEqual([true, true]);
  click(button("Cancel"));
  await flush();
  await edit(host, "chat-b");
  expect([kindRadio("Decision model").disabled, has("In use by Routing (judgement LLM). Change that first.")]).toEqual([true, true]);
});

// ---- where a decision model is offered ----

// ---- embedding models: filter bar, row tags, kind locks, and Memory picker ----

test("ProviderModels hides kind filter bar for chat-only lists, shows it on demand, tags embedding models, and skips price suggestions", () => {
  const chatOnlyModels: ModelForm[] = [
    { id: "c1", modelId: "chat-a", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" }
  ];
  const chatMount = mount(
    <ProviderModels
      providerKey="gw"
      providerType="custom"
      models={chatOnlyModels}
      config={config}
      catalog={{ models: [], source: "configured" }}
      locked={false}
      onRefreshCatalog={() => {}}
      onSaveModels={async () => {}}
    />
  );
  expect(chatMount.host.querySelector('[data-slot="model-kind-filter"]') === null).toBe(true);

  const mixedModels: ModelForm[] = [
    ...MODELS,
    { id: "r4", modelId: "text-embedding-3-small", input: ["text", "image"], supportsReasoning: true, protocol: "chat", kind: "embedding" }
  ];
  const mixedConfig = {
    ...config,
    memory: { embedding: { model: "gw/text-embedding-3-small" } }
  } as unknown as SettingsConfigResponse;
  const pricing = {
    planSuggested: false,
    models: {
      "text-embedding-3-small": {
        found: null,
        suggestion: {
          ref: "litellm:gpt-5",
          origin: "litellm" as const,
          label: "OpenAI gpt-5",
          dataDate: "2026-12-01",
          rates: { input: 1, output: 2, cacheRead: null, cacheWrite: null, cacheWrite1h: null }
        }
      }
    }
  };
  const { host } = mount(
    <ProviderModels
      providerKey="gw"
      providerType="custom"
      models={mixedModels}
      config={mixedConfig}
      catalog={{ models: [], source: "configured" }}
      pricing={pricing}
      locked={false}
      onRefreshCatalog={() => {}}
      onSaveModels={async () => {}}
    />
  );
  const embRow = row(host, "text-embedding-3-small");
  expect(embRow.textContent).toContain("Embedding");
  expect(embRow.textContent).not.toContain("Memory");
  expect(embRow.querySelector('[aria-label="Image input"]') === null).toBe(true);
  expect(embRow.querySelector('[aria-label="Reasoning"]') === null).toBe(true);
  expect(embRow.textContent?.includes("Chat Completions")).toBe(false);
  expect(host.querySelector('[data-price-suggestion="text-embedding-3-small"]') === null).toBe(true);

  // Opening the embedding model shows its Memory usage inside the editor dialog.
  click(embRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!);
  expect(document.querySelector('[data-slot="model-used-by"]')?.textContent).toContain("Memory");
  click(button("Cancel"));

  const filterBar = host.querySelector<HTMLElement>('[data-slot="model-kind-filter"]');
  expect(filterBar !== null).toBe(true);
  const embFilterBtn = host.querySelector<HTMLButtonElement>('[data-kind-filter="embedding"]')!;
  click(embFilterBtn);
  expect(Array.from(host.querySelectorAll<HTMLElement>("[data-model-row]")).map((el) => el.dataset.modelRow)).toEqual(["text-embedding-3-small"]);
});

test("embeddingModelRefOptions lists only kind=embedding models on supporting providers while keeping legacy current choices", () => {
  const mixed = {
    models: {
      default: { model: "oa/gpt-5", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        oa: {
          type: "openai",
          name: "OpenAI",
          models: [
            { id: "gpt-5", input: ["text"] },
            { id: "text-embedding-3-small", input: ["text"], kind: "embedding" }
          ]
        },
        ant: {
          type: "kilo",
          name: "Kilo",
          models: [
            { id: "claude-sonnet", input: ["text"] },
            { id: "bad-emb", input: ["text"], kind: "embedding" }
          ]
        },
        gw: {
          type: "custom",
          name: "Gateway",
          models: [
            { id: "judge", input: ["text"], kind: "decision" },
            { id: "legacy-emb", input: ["text"] },
            { id: "vec-1", input: ["text"], kind: "embedding" }
          ]
        }
      }
    },
    agent: config.agent,
    memory: { embedding: { model: "" } }
  } as unknown as SettingsConfigResponse;

  expect(embeddingModelRefOptions(mixed, "").options).toEqual([
    { value: "oa/text-embedding-3-small", label: "OpenAI/text-embedding-3-small" },
    { value: "gw/vec-1", label: "Gateway/vec-1" }
  ]);
  // Chat menus and modelRefOptions exclude embedding models.
  expect(modelRefOptions(mixed).map((o) => o.value)).toEqual(["oa/gpt-5", "ant/claude-sonnet", "gw/legacy-emb"]);
  expect(modelMenuGroups(mixed, new Set()).flatMap((g) => g.models.map((m) => m.ref))).toEqual([
    "oa/gpt-5",
    "ant/claude-sonnet",
    "gw/legacy-emb"
  ]);

  const legacyRes = embeddingModelRefOptions(mixed, "gw/legacy-emb");
  expect(legacyRes.currentIsLegacy).toBe(true);
  expect(legacyRes.currentProviderLabel).toBe("Gateway");
  expect(legacyRes.options[0]).toEqual({ value: "gw/legacy-emb", label: "Gateway/legacy-emb" });

  // RouteModelPicker's embeddingsOnly menu mirrors the same provider + kind filter while keeping legacy current choices.
  expect(modelMenuGroups(mixed, new Set(), undefined, { embeddingsOnly: true }).flatMap((g) => g.models.map((m) => m.ref))).toEqual([
    "oa/text-embedding-3-small",
    "gw/vec-1"
  ]);
  expect(modelMenuGroups(mixed, new Set(), "gw/legacy-emb", { embeddingsOnly: true }).flatMap((g) => g.models.map((m) => m.ref))).toEqual([
    "oa/text-embedding-3-small",
    "gw/legacy-emb",
    "gw/vec-1"
  ]);
});

test("switching from incomplete Your price to Embedding and back to Chat restores price validity", () => {
  renderDialog("custom");
  const priceGroup = group("Price")!;
  const yourPrice = Array.from(priceGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
    .find((el) => el.textContent?.includes("Your price"))!;
  click(yourPrice);
  // Make another edit so Save is disabled solely because Your price is incomplete.
  click(dialog().querySelector<HTMLElement>('[role="switch"][aria-label="Reasoning"]')!);
  expect(button("Save").disabled).toBe(true);
  click(kindRadio("Embedding model"));
  expect(button("Save").disabled).toBe(false);
  // Returning to Chat remounts PriceField in Automatic mode; Save must stay enabled.
  click(kindRadio("Chat model"));
  expect(button("Save").disabled).toBe(false);
});
