import { expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { api } from "@/lib/api-paths";
import { SettingsPage } from "@/routes/settings/SettingsPage";
import { jsonResponse, withFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settleUntil, settleRounds, typeInto } from "../helpers/mount.js";

// Adding models to a provider, in place above its models: its own list,
// searchable and grouped by vendor when it serves several, models already
// added ticked and locked, any id it doesn't list added by hand; Add saves
// the ticked ones to the provider at once.

let container: HTMLElement | null = null;

function render(node: ReactNode): void {
  container = mount(node).host;
}

function mockConfig() {
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: { model: "claude/claude-opus-4-7", reasoningEffort: "medium", modelFallbacks: [] },
      prices: { autoUpdate: true },
      providers: {
        claude: {
          type: "custom",
          baseURL: "https://api.anthropic.com",
          models: [{ id: "claude-opus-4-7", input: ["text", "image"], supportsReasoning: true }],
          apiKeyConfigured: true
        }
      }
    },
    memory: { embedding: { model: "" } },
    agent: {
      preferences: "",
      modelOverrides: { manager: false, worker: false, personal: false },
      managerModel: { model: "claude/claude-opus-4-7", reasoningEffort: "medium" },
      managerModelFallbacks: [],
      workerModel: { model: "claude/claude-opus-4-7", reasoningEffort: "medium" },
      workerModelFallbacks: [], personalModel: { model: "claude/claude-opus-4-7", reasoningEffort: "medium" }, personalModelFallbacks: []
    }
  };
}

const item = (id: string, extra: Record<string, unknown> = {}) => ({
  id, input: ["text", "image"], ...extra
});

const LISTED = [
  item("claude-opus-4-7", { supportsReasoning: true }),
  item("claude-sonnet-4-6", { input: ["text"], declared: { image: false, reasoning: true } })
];

async function withProviderPage(
  run: (ctx: { saved: unknown[]; calls: FetchCall[] }) => Promise<void>,
  opts: { source?: string; models?: unknown[]; failFirstCatalog?: boolean; refreshedModels?: unknown[]; holdCatalog?: boolean } = {}
): Promise<void> {
  const saved: unknown[] = [];
  let catalogCalls = 0;
  // What the server holds: a save's models, as the real one answers with them.
  let current = mockConfig();
  await withFetch(({ url, init }) => {
    if (url.startsWith(api.settingsProviderModels("claude"))) {
      catalogCalls += 1;
      if (opts.failFirstCatalog && catalogCalls === 1) throw new Error("backend restarting");
      if (opts.holdCatalog) return new Promise<Response>(() => {});
      const refreshed = url.includes("refresh=1") && opts.refreshedModels;
      return jsonResponse({ ok: true, providerName: "claude", providerType: "custom", source: opts.source ?? "live", cached: false, models: refreshed || opts.models || LISTED });
    }
    if (url === api.settingsProvider("claude") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { models?: unknown[] };
      saved.push(body);
      const nextClaude = {
        ...current.models.providers.claude,
        ...(body.models ? { models: body.models as typeof current.models.providers.claude.models } : {})
      };
      current = { ...current, models: { ...current.models, providers: { claude: nextClaude } } };
      return jsonResponse({ ok: true, id: "claude", provider: nextClaude, config: current });
    }
    if (url === api.settingsConfig) return jsonResponse(current);
    if (url.endsWith("/check")) return jsonResponse({ ok: true, providerName: "claude", result: "ready", modelCount: 2, checkedAt: "2026-01-01T00:00:00.000Z" });
    return jsonResponse({ ok: true, models: [] });
  }, async (calls) => {
    render(
      <MemoryRouter initialEntries={["/settings?tab=providers"]}>
        <SettingsPage />
      </MemoryRouter>
    );
    await settleUntil(() => !!container!.querySelector('[data-provider-row="claude"]'), "providers list");
    act(() => container!.querySelector<HTMLElement>('[data-provider-row="claude"]')!.click());
    await settleRounds(4);
    await run({ saved, calls });
  });
}

const dialog = () => document.querySelector<HTMLElement>('[data-slot="add-models-panel"]');
const editor = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]');
const button = (scope: ParentNode | null, text: string) =>
  Array.from(scope?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent?.trim() === text);
const catalogIds = () => Array.from(dialog()?.querySelectorAll("[data-catalog-item]") ?? []).map((el) => el.getAttribute("data-catalog-item"));
const tick = (id: string) => act(() => dialog()!.querySelector<HTMLInputElement>(`[data-catalog-item="${id}"] input[type="checkbox"]`)!.click());
const modelRows = () => Array.from(container!.querySelectorAll("[data-model-row]")).map((el) => el.getAttribute("data-model-row"));

async function openAdd(): Promise<void> {
  act(() => button(container, "Add models")!.click());
  await settleRounds(4);
}

async function openEdit(id: string): Promise<HTMLElement> {
  act(() => container!.querySelector<HTMLElement>(`[data-model-row="${id}"] button[aria-expanded]`)!.click());
  await settleRounds(4);
  return editor()!;
}

const switchOn = (scope: HTMLElement, label: string) =>
  scope.querySelector(`[role="switch"][aria-label="${label}"]`)!.getAttribute("aria-checked") === "true";

test("an id the provider doesn't list is added by hand, with image input and reasoning on; Enter adds it as Add does", async () => {
  await withProviderPage(async () => {
    await openAdd();
    const byId = dialog()!.querySelector<HTMLInputElement>("input[data-custom-model]")!;
    typeInto(byId, "my-gateway-model");
    act(() => button(dialog(), "Add")!.click());
    await settleRounds(4);
    expect(byId.value).toBe("");
    typeInto(byId, "my-other-model");
    act(() => { byId.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await settleRounds(4);
    expect(catalogIds().slice(0, 2)).toEqual(["my-gateway-model", "my-other-model"]);
    // An id already there cannot be added twice.
    typeInto(byId, "claude-opus-4-7");
    expect(button(dialog(), "Add")!.disabled).toBe(true);
    act(() => button(dialog(), "Add 2 models")!.click());
    await settleRounds(4);
    expect(modelRows()).toEqual(["claude-opus-4-7", "my-gateway-model", "my-other-model"]);
    const edit = await openEdit("my-gateway-model");
    expect([switchOn(edit, "Image input"), switchOn(edit, "Reasoning")]).toEqual([true, true]);
  });
});

test("with no list to go by (its fetch failed), an id already on the provider still cannot be added twice", async () => {
  await withProviderPage(async () => {
    await openAdd();
    expect(catalogIds()).toEqual([]);
    typeInto(dialog()!.querySelector<HTMLInputElement>("input[data-custom-model]")!, "claude-opus-4-7");
    expect(button(dialog(), "Add")!.disabled).toBe(true);
  }, { failFirstCatalog: true });
});

test("a picked model the refreshed list no longer has is not counted, and nothing is added for it", async () => {
  await withProviderPage(async () => {
    await openAdd();
    tick("claude-sonnet-4-6");
    expect(button(dialog(), "Add 1 model")).toBeDefined();
    act(() => button(dialog(), "Refresh")!.click());
    await settleRounds(4);
    expect(catalogIds()).toEqual(["claude-opus-4-7"]);
    expect(button(dialog(), "Save changes")!.disabled).toBe(true);
  }, { refreshedModels: [LISTED[0]] });
});

test("unused existing models can be unticked, cleared in bulk, and swapped with new ones in one save while preserving in-use models", async () => {
  const saved: unknown[] = [];
  let current = {
    ...mockConfig(),
    models: {
      ...mockConfig().models,
      providers: {
        claude: {
          type: "custom",
          baseURL: "https://api.anthropic.com",
          models: [
            { id: "claude-opus-4-7", input: ["text", "image"], supportsReasoning: true },
            { id: "claude-sonnet-4-6", input: ["text"], supportsReasoning: false },
            { id: "claude-haiku-4-5", input: ["text", "image"], supportsReasoning: true }
          ],
          apiKeyConfigured: true
        }
      }
    }
  };
  const catalog = [
    item("claude-opus-4-7", { supportsReasoning: true }),
    item("claude-sonnet-4-6", { input: ["text"], supportsReasoning: false }),
    item("claude-haiku-4-5", { supportsReasoning: true }),
    item("claude-new-5", { supportsReasoning: true })
  ];
  await withFetch(({ url, init }) => {
    if (url.startsWith(api.settingsProviderModels("claude"))) {
      return jsonResponse({ ok: true, providerName: "claude", providerType: "custom", source: "live", cached: false, models: catalog });
    }
    if (url === api.settingsProvider("claude") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { models?: unknown[] };
      saved.push(body);
      const nextClaude = {
        ...current.models.providers.claude,
        ...(body.models ? { models: body.models as typeof current.models.providers.claude.models } : {})
      };
      current = { ...current, models: { ...current.models, providers: { claude: nextClaude } } };
      return jsonResponse({ ok: true, id: "claude", provider: nextClaude, config: current });
    }
    if (url === api.settingsConfig) return jsonResponse(current);
    if (url.endsWith("/check")) return jsonResponse({ ok: true, providerName: "claude", result: "ready", modelCount: 4, checkedAt: "2026-01-01T00:00:00.000Z" });
    return jsonResponse({ ok: true, models: [] });
  }, async () => {
    render(
      <MemoryRouter initialEntries={["/settings?tab=providers&provider=claude"]}>
        <SettingsPage />
      </MemoryRouter>
    );
    await settleUntil(() => !!container!.querySelector('[data-slot="provider-page"]'), "provider page");
    await settleRounds(4);
    await openAdd();

    // Default model is locked; unused existing models are checked and enabled.
    const opus = dialog()!.querySelector<HTMLInputElement>('[data-catalog-item="claude-opus-4-7"] input')!;
    const sonnet = dialog()!.querySelector<HTMLInputElement>('[data-catalog-item="claude-sonnet-4-6"] input')!;
    const haiku = dialog()!.querySelector<HTMLInputElement>('[data-catalog-item="claude-haiku-4-5"] input')!;
    expect([opus.checked, opus.disabled]).toEqual([true, true]);
    expect([sonnet.checked, sonnet.disabled]).toEqual([true, false]);
    expect([haiku.checked, haiku.disabled]).toEqual([true, false]);

    // Clear unused (2) unticks sonnet & haiku while keeping opus checked.
    act(() => button(dialog(), "Clear unused (2)")!.click());
    await settleRounds(2);
    expect([opus.checked, sonnet.checked, haiku.checked]).toEqual([true, false, false]);
    expect(dialog()!.querySelector('[data-slot="picker-selection-summary"]')?.textContent).toContain("−2 removed");
    expect(button(dialog(), "Remove 2 models")).toBeDefined();

    // Pick a new model as well: combined diff and Save (2 models).
    tick("claude-new-5");
    await settleRounds(2);
    expect(dialog()!.querySelector('[data-slot="picker-selection-summary"]')?.textContent).toContain("+1 added · −2 removed");
    act(() => button(dialog(), "Save (2 models)")!.click());
    await settleRounds(4);

    expect(dialog()).toBeNull();
    expect(modelRows()).toEqual(["claude-opus-4-7", "claude-new-5"]);
    expect((saved.at(-1) as { models: Array<{ id: string }> }).models.map((m) => m.id)).toEqual([
      "claude-opus-4-7",
      "claude-new-5"
    ]);
  });
});
