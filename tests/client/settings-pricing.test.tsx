import { expect, jest, test } from "bun:test";
import { act } from "react";
import { useLocation } from "react-router";
import type { PriceMatchDto, PriceMatchResponse, ProviderPricingResponse } from "@shared/api/pricing";
import { api } from "@/lib/api-paths";
import { EditModelPanel } from "@/routes/settings/EditModelPanel";
import { ProvidersPane } from "@/routes/settings/ProvidersPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import { type ModelForm } from "@/routes/settings/provider-form";
import type { SettingsConfigResponse } from "@shared/settings";
import { fakeClock, realClock } from "../helpers/fake-clock.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, mountAsync, settleRounds, typeInto } from "../helpers/mount.js";

const MODEL: ModelForm = { id: "row-1", modelId: "openai/gpt-6.1-sol", input: ["text"], supportsReasoning: true, protocol: "responses", kind: "chat" };
const SUGGESTED: PriceMatchDto = { ref: "litellm:gpt-6.1-sol", label: "OpenAI gpt-6.1-sol", origin: "litellm", rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: null }, dataDate: "2026-10-15" };
const OPUS: PriceMatchDto = { ref: "litellm:claude-opus-5-5", label: "Anthropic claude-opus-5-5", origin: "litellm", rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 }, dataDate: "2026-10-21" };

const dialog = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
const has = (text: string) => dialog().textContent?.includes(text) ?? false;
const button = (text: string) => Array.from(dialog().querySelectorAll("button")).find((el) => el.textContent?.trim() === text)!;
const radio = (text: string) => Array.from(dialog().querySelectorAll<HTMLButtonElement>('[aria-label="Price"] [role="radio"]')).find((el) => el.textContent?.trim() === text)!;
const input = (label: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const click = (el: HTMLElement) => act(() => el.click());
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
function routes(match: PriceMatchResponse, search: PriceMatchDto[] = []) {
  return mockFetch((call) => {
    if (call.url.includes("/api/pricing/match")) return jsonResponse(match);
    if (call.url.includes("/api/pricing/catalog")) return jsonResponse({ results: search });
    return jsonResponse({}, 404);
  });
}

let saved: ModelForm[] = [];
async function renderDialog(model: ModelForm = MODEL) {
  saved = [];
  await mountAsync(
    <EditModelPanel model={model} providerType="custom" providerName="gw" declared={undefined} locked={false}
      onCancel={() => {}} onSave={async (next) => { saved.push(next); }} />
  );
  await flush();
}

test("nothing found: No price found, and a suggestion taken with Use its price", async () => {
  routes({ found: null, suggestion: SUGGESTED });
  await renderDialog();
  expect(has("No price found.")).toBe(true);
  expect(has("Looks like OpenAI gpt-6.1-sol.")).toBe(true);
  click(button("Use its price"));
  click(button("Save"));
  expect(saved.map((m) => m.price)).toStrictEqual([{ as: "litellm:gpt-6.1-sol" }]);
});

test("a price of its own typed wrong cannot be saved, rather than saved as Automatic", async () => {
  routes({ found: null, suggestion: null });
  await renderDialog({ ...MODEL, price: { input: 1, output: 1 } });
  await typeInto(input("Input"), "-1");
  expect(button("Save").disabled).toBe(true);
});

test("Price as… searches the price lists and saves the model chosen", async () => {
  routes({ found: null, suggestion: null }, [OPUS]);
  await renderDialog();
  click(radio("Price as…"));
  expect(button("Save").disabled).toBe(true);
  expect(input("Search price lists").getAttribute("placeholder")).toBe("Search models…");
  expect(input("Search price lists").className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-background", "focus:border-ring"]));
  // The search waits 250 ms after the last key.
  fakeClock();
  await typeInto(input("Search price lists"), "opus");
  await act(async () => { jest.advanceTimersByTime(249); });
  await flush();
  expect(button("Anthropic claude-opus-5-5") === undefined).toBe(true);
  await act(async () => { jest.advanceTimersByTime(1); });
  await flush();
  realClock();
  click(button("Anthropic claude-opus-5-5"));
  click(button("Save"));
  expect(saved.map((m) => m.price)).toStrictEqual([{ as: "litellm:claude-opus-5-5" }]);
});

// ---- the Providers pane: Billing, the Models section ----

const AGENT = { modelOverrides: { manager: false, worker: false, personal: false }, managerModel: { model: "" }, managerModelFallbacks: [], workerModel: { model: "" }, workerModelFallbacks: [], personalModel: { model: "" }, personalModelFallbacks: [] };
const CONFIG = {
  ok: true,
  restartRequired: false,
  models: {
    default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] },
    prices: { autoUpdate: true },
    providers: {
      gw: { type: "custom", baseURL: "https://gw.example.test/v1", billing: "usage", apiKeyConfigured: true, models: [{ id: "openai/gpt-6.1-sol", input: ["text"] }, { id: "other", input: ["text"] }] },
      gw2: { type: "custom", baseURL: "https://gw2.example.test/v1", billing: "usage", apiKeyConfigured: true, models: [{ id: "second", input: ["text"] }] }
    }
  },
  memory: { embedding: { model: "" } },
  agent: AGENT
} as unknown as SettingsConfigResponse;

let search = "";
function Where() {
  search = useLocation().search;
  return null;
}
async function renderPane(path: string, pricing: ProviderPricingResponse = { planSuggested: false, models: {} }, config = CONFIG) {
  const posts: unknown[] = [];
  // A save answers with the providers as saved, as the server does.
  let current = config as unknown as { models: { providers: Record<string, Record<string, unknown>> } };
  mockFetch((call) => {
    if (call.url === api.settingsConfig) {
      return jsonResponse(current);
    }
    if (call.url.startsWith(`${api.settingsProviders}/`) && call.init?.method === "PATCH") {
      const id = decodeURIComponent(call.url.slice(`${api.settingsProviders}/`.length));
      const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
      posts.push({ id, ...body });
      const nextProvider = { ...current.models.providers[id], ...body };
      current = { ...current, models: { ...current.models, providers: { ...current.models.providers, [id]: nextProvider } } };
      return jsonResponse({ ok: true, id, provider: nextProvider, config: current });
    }
    if (call.url.startsWith(api.pricingProvider("gw"))) return jsonResponse(pricing);
    if (call.url.startsWith(api.pricingStatus)) return jsonResponse({ autoUpdate: true, litellmDate: "2026-10-15", modelsDevDate: "2026-10-21", openrouterDate: "2026-10-21" });
    if (call.url.includes("/api/pricing/match")) return jsonResponse({ found: null, suggestion: null });
    return jsonResponse({ ok: true, providerName: "gw", providerType: "custom", source: "configured", cached: false, models: [] });
  });
  const view = mount(<><SettingsConfigProvider><ProvidersPane /></SettingsConfigProvider><Where /></>, { path });
  await settleRounds();
  return { ...view, posts };
}

test("a model Automatic finds no price for offers its suggestion on its row, and taking it saves Price as", async () => {
  const { host, posts } = await renderPane("/settings?tab=providers&provider=gw", {
    planSuggested: false,
    models: { "openai/gpt-6.1-sol": { found: null, suggestion: SUGGESTED }, other: { found: null, suggestion: null } }
  });
  const lines = host.querySelectorAll("[data-price-suggestion]");
  expect(lines.length).toBe(1);
  expect(lines[0]!.textContent).toContain("Looks like OpenAI gpt-6.1-sol.");
  await act(async () => { [...lines[0]!.querySelectorAll("button")].find((b) => b.textContent === "Use its price")!.click(); });
  await settleRounds();
  const saved = (posts.at(-1) as { id: string; models: Array<{ id: string; price?: unknown }> }).models;
  expect(saved.map((m) => m.price ?? null)).toEqual([{ as: "litellm:gpt-6.1-sol" }, null]);
});

test("opening a model's inline editor hides its quick-action Use its price line", async () => {
  const { host } = await renderPane("/settings?tab=providers&provider=gw", {
    planSuggested: false,
    models: { "openai/gpt-6.1-sol": { found: null, suggestion: SUGGESTED }, other: { found: null, suggestion: null } }
  });
  expect(host.querySelector('[data-price-suggestion="openai/gpt-6.1-sol"]') !== null).toBe(true);
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-model-row="openai/gpt-6.1-sol"] button[aria-expanded]')!.click();
  });
  await settleRounds();
  expect(document.querySelector('[data-slot="model-editor"]') !== null).toBe(true);
  expect(host.querySelector('[data-price-suggestion="openai/gpt-6.1-sol"]') === null).toBe(true);
});

test("Add models opened by a link and cancelled adds nothing, opens nothing, and opens empty next time", async () => {
  const { host, posts } = await renderPane("/settings?tab=providers&provider=gw&model=acme-gone");
  const dialog = () => document.querySelector<HTMLElement>('[data-slot="add-models-panel"]');
  await act(async () => { [...dialog()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel")!.click(); });
  await settleRounds();
  expect(dialog() === null).toBe(true);
  expect(posts).toStrictEqual([]);
  await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add models")!.click(); });
  await settleRounds();
  expect(dialog()!.textContent?.includes("acme-gone")).toBe(false);
});

test("a model link whose provider is not saved is forgotten with it", async () => {
  await renderPane("/settings?tab=providers&provider=nobody&model=openai%2Fgpt-6.1-sol");
  expect(new URLSearchParams(search).get("model")).toBeNull();
  await renderPane("/settings?tab=providers&model=openai%2Fgpt-6.1-sol");
  expect(new URLSearchParams(search).get("model")).toBeNull();
  expect(document.querySelector('[data-slot="add-models-panel"], [data-slot="model-editor"]') === null).toBe(true);
});

test("taking the plan suggestion is saved with the connection", async () => {
  const { host, posts } = await renderPane("/settings?tab=providers&provider=gw", { planSuggested: true, models: {} });
  await act(async () => { [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith("Connection"))!.click(); });
  await settleRounds();
  await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent === "Set to Subscription or plan")!.click(); });
  const bar = host.querySelector<HTMLElement>('[data-slot="provider-save-bar"]')!;
  await act(async () => { [...bar.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save & check")!.click(); });
  await settleRounds();
  expect((posts.at(-1) as { id: string; billing?: string }).billing).toBe("plan");
});

test("Providers pane omits the standalone automatic prices card", async () => {
  const { host } = await renderPane("/settings?tab=providers");
  expect(host.querySelector('[data-setting-anchor="prices"]') === null).toBe(true);
  expect(host.querySelector('button[aria-label="Update prices automatically"]') === null).toBe(true);
});
