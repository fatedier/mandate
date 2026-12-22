import { describe, expect, test } from "bun:test";
import { act } from "react";
import { useLocation } from "react-router";
import { api } from "@/lib/api-paths";
import { ProvidersPane } from "@/routes/settings/ProvidersPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, withFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settleRounds, typeInto } from "../helpers/mount.js";

// Settings › Providers: a list of providers (here one column, as on a
// narrow screen: the test DOM has no width), each opening a page of its own
// (?provider=<name>) with two tabs, its models and its connection; each
// provider saves on its own. What is done to a saved provider's models is
// saved at once; its connection waits for the page's Save, which checks it.

let container: HTMLElement | null = null;
let search = "";
function Where() {
  search = useLocation().search;
  return null;
}

/** Settings' Refresh, which lives in the page header. */

function render(path = "/settings?tab=providers"): void {
  container = mount(
    <>
      <SettingsConfigProvider>
        <ProvidersPane />
      </SettingsConfigProvider>
      <Where />
    </>,
    { path }
  ).host;
}

type ProviderFixture = Record<string, unknown>;

/** Only the fields the pane reads; the cast keeps the fixtures small. */
function mockConfig(providers: Record<string, ProviderFixture>, defaultModel = "", embeddingModel = ""): SettingsConfigResponse {
  const selection = { model: defaultModel, reasoningEffort: "provider-default" };
  return {
    ok: true,
    restartRequired: false,
    models: { default: { ...selection, modelFallbacks: [] }, prices: { autoUpdate: true }, providers },
    memory: { embedding: { model: embeddingModel } },
    agent: {
      modelOverrides: { manager: false, worker: false, personal: false },
      managerModel: selection,
      managerModelFallbacks: [],
      workerModel: selection,
      workerModelFallbacks: [], personalModel: selection, personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
}

function openaiFixture(baseURL = "https://api.openai.com/v1"): ProviderFixture {
  return { type: "openai", baseURL, models: [{ id: "gpt-5", input: ["text"] }], apiKeyConfigured: true };
}

function anthropicFixture(): ProviderFixture {
  return { type: "custom", baseURL: "https://api.anthropic.com/v1", models: [{ id: "claude-opus-4", input: ["text", "image"] }], apiKeyConfigured: true };
}

function proxyFixture(apiKeyConfigured = false): ProviderFixture {
  return {
    type: "custom",
    baseURL: "http://127.0.0.1:9/v1",
    models: [{ id: "model-a", input: ["text"] }, { id: "model-b", input: ["text"] }],
    apiKeyConfigured
  };
}

function codexFixture(): ProviderFixture {
  return {
    type: "codex",
    baseURL: "",
    serviceTier: "",
    models: [{ id: "gpt-5.5", input: ["text"] }],
    apiKeyConfigured: false,
    auth: { status: "authenticated", configured: true, accountId: "acc", email: "dev@example.com" }
  };
}

function emptyCatalog(): Record<string, unknown> {
  return { ok: true, providerName: "openai", providerType: "openai", source: "configured", cached: false, models: [] };
}

const READY = { ok: true, result: "ready", modelCount: 3, checkedAt: "2026-01-01T00:00:00.000Z" };

/** Every request the pane makes besides the config: checks answer ready, catalogs empty. */
function others(call: FetchCall): Response {
  if (call.url.endsWith("/check")) return jsonResponse({ ...READY, providerName: decodeURIComponent(call.url.split("/").at(-2)!) });
  return jsonResponse(emptyCatalog());
}

const isConfig = (call: FetchCall) => call.url === api.settingsConfig;
const isPost = (call: FetchCall) => (call.init?.method ?? "GET") !== "GET";
const isProviderCreate = (call: FetchCall) => call.url === api.settingsProviders && call.init?.method === "POST";
const providerMutationId = (call: FetchCall, method: "PATCH" | "DELETE"): string | null => {
  if (call.init?.method !== method) return null;
  const prefix = `${api.settingsProviders}/`;
  if (!call.url.startsWith(prefix)) return null;
  const rest = call.url.slice(prefix.length);
  if (!rest || rest.includes("/")) return null;
  return decodeURIComponent(rest);
};
const providerSavedResponse = (
  id: string,
  providers: Record<string, ProviderFixture>,
  defaultModel = "",
  embeddingModel = ""
) => jsonResponse({ ok: true, id, provider: providers[id], config: mockConfig(providers, defaultModel, embeddingModel) });
const providerDeletedResponse = (
  id: string,
  providers: Record<string, ProviderFixture>,
  defaultModel = "",
  embeddingModel = ""
) => jsonResponse({ ok: true, id, config: mockConfig(providers, defaultModel, embeddingModel) });
const checksIn = (calls: FetchCall[]) =>
  calls.filter((c) => c.url.endsWith("/check")).map((c) => [decodeURIComponent(c.url.split("/").at(-2)!), JSON.parse(String(c.init!.body)).maxAgeMs]);

const rows = () => Array.from(container!.querySelectorAll<HTMLElement>("[data-provider-row]"));
const row = (name: string) => container!.querySelector<HTMLElement>(`[data-provider-row="${name}"]`);
const page = () => container!.querySelector<HTMLElement>('[data-slot="provider-page"]');
const saveBar = () => container!.querySelector<HTMLElement>('[data-slot="provider-save-bar"]');
const buttonsOf = (scope: ParentNode) => Array.from(scope.querySelectorAll<HTMLButtonElement>("button"));
const button = (scope: ParentNode, text: string) => buttonsOf(scope).find((el) => el.textContent?.trim() === text);
const input = (scope: ParentNode, label: string) => scope.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
const inputWithValue = (scope: ParentNode, value: string) => Array.from(scope.querySelectorAll("input")).find((el) => el.value === value);

function click(el: HTMLElement): void {
  act(() => el.click());
}

/** The page's tab, by its label. */
async function showTab(label: "Models" | "Connection"): Promise<void> {
  click(Array.from(page()!.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) => el.textContent?.startsWith(label))!);
  await settleRounds();
}

/** Opens a provider's page on its Connection tab, or on `tab`. */
async function open(name: string, tab: "Models" | "Connection" = "Connection"): Promise<HTMLElement> {
  click(row(name)!);
  await settleRounds();
  if (tab === "Connection") await showTab("Connection");
  return page()!;
}

/** The save bar's Save: "Save & check" where saving checks the provider too. */
const saveButton = () => buttonsOf(saveBar()!).find((el) => ["Save", "Save & check"].includes(el.textContent?.trim() ?? ""));

async function back(): Promise<void> {
  click(button(page()!, "Providers")!);
  await settleRounds();
}

async function addProvider(title = "Custom API"): Promise<void> {
  click(container!.querySelector<HTMLElement>('[aria-label="Add provider"]')!);
  await settleRounds();
  const dialog = document.querySelector('[role="dialog"]')!;
  click(buttonsOf(dialog).find((el) => (el.textContent ?? "").includes(title))!);
  await settleRounds();
}

async function openMenu(): Promise<void> {
  const trigger = page()!.querySelector<HTMLButtonElement>('[aria-label="Provider actions"]')!;
  act(() => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });
  await settleRounds();
}

const menuItem = (text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.trim() === text);

/** The InlineError a page's save bar shows: its sentence and the small line below. */
function footerError(scope: HTMLElement | null): { message: string; detail: string | null } | null {
  const el = scope?.querySelector('[data-slot="inline-error"]');
  if (!el) return null;
  return { message: el.querySelector("span")?.textContent ?? "", detail: el.querySelector("p")?.textContent ?? null };
}

describe("the Providers list", () => {
  test("a link to a provider that did not exist leaves no way back to one that does later", async () => {
    await withFetch(
      (call) => {
        if (isProviderCreate(call)) {
          return providerSavedResponse("provider", {
            openai: openaiFixture(),
            provider: { name: "provider", type: "custom", baseURL: "", models: [], apiKeyConfigured: false }
          });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        return others(call);
      },
      async () => {
        render("/settings?tab=providers&provider=provider");
        await settleRounds();
        await addProvider();
        click(saveButton()!);
        await settleRounds();
        expect(new URLSearchParams(search).get("provider")).toBe("provider");
        await back();
        expect(page() === null).toBe(true);
        expect(new URLSearchParams(search).get("provider")).toBeNull();
      }
    );
  });

});

describe("the list's groups, order and search", () => {
  const acpFixture = (): ProviderFixture => ({
    type: "acp", baseURL: "", models: [{ id: "gpt-5.4", input: ["text"] }], apiKeyConfigured: false,
    acp: { preset: "codex", command: "codex", args: ["app-server"] }
  });
  const isOrderPut = (call: FetchCall) => call.url === api.settingsProviderOrder && call.init?.method === "PUT";
  const groupRows = (group: "acp" | "api") =>
    Array.from(container!.querySelectorAll<HTMLElement>(`[data-slot="provider-rail-group"][data-group="${group}"] [data-provider-row]`)).map((el) => el.dataset.providerRow);

  test("providers sit in two groups; Move up from a provider's menu saves the new order within its group", async () => {
    const orders: string[][] = [];
    let providers: Record<string, ProviderFixture> = { openai: openaiFixture(), "codex-cli": acpFixture(), anthropic: anthropicFixture() };
    await withFetch(
      (call) => {
        if (isOrderPut(call)) {
          const ids = (JSON.parse(String(call.init!.body)) as { ids: string[] }).ids;
          orders.push(ids);
          providers = Object.fromEntries(ids.map((id) => [id, providers[id]!]));
          return jsonResponse({ ok: true, config: mockConfig(providers) });
        }
        if (isConfig(call)) return jsonResponse(mockConfig(providers));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        expect([groupRows("acp"), groupRows("api")]).toStrictEqual([["codex-cli"], ["openai", "anthropic"]]);
        await open("anthropic", "Models");
        await openMenu();
        expect(menuItem("Move down")!.getAttribute("data-disabled")).not.toBeNull();
        click(menuItem("Move up")!);
        await settleRounds();
        // The other group keeps its place in the saved order.
        expect(orders).toStrictEqual([["anthropic", "codex-cli", "openai"]]);
        await back();
        expect(groupRows("api")).toStrictEqual(["anthropic", "openai"]);
      }
    );
  });

  test("the search finds providers by name and by their models; a model it finds opens its settings, and nothing can be dragged meanwhile", async () => {
    await withFetch(
      (call) => isConfig(call) ? jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() })) : others(call),
      async () => {
        render();
        await settleRounds();
        expect(container!.querySelectorAll("[data-drag-handle]").length).toBe(2);
        typeInto(input(container!, "Search providers and models")!, "claude");
        await settleRounds();
        expect(rows().map((el) => el.dataset.providerRow)).toStrictEqual(["anthropic"]);
        expect(container!.querySelectorAll("[data-drag-handle]").length).toBe(0);
        click(container!.querySelector<HTMLElement>('[data-model-hit="claude-opus-4"]')!);
        await settleRounds();
        expect(page()?.querySelector('[data-slot="provider-title"]')?.textContent).toBe("anthropic");
        expect(document.querySelector('[data-slot="model-editor"]')?.getAttribute("aria-label")).toBe("Edit claude-opus-4");
      }
    );
  });

  test("All models lists every saved model with its provider, and a row opens that model on its provider's page", async () => {
    await withFetch(
      (call) => isConfig(call) ? jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() }, "openai/gpt-5")) : others(call),
      async () => {
        render();
        await settleRounds();
        click(container!.querySelector<HTMLElement>('[data-slot="provider-rail-all"]')!);
        await settleRounds();
        const list = container!.querySelector<HTMLElement>('[data-slot="all-models"]')!;
        expect(Array.from(list.querySelectorAll<HTMLElement>("[data-all-models-row]")).map((el) => el.dataset.allModelsRow))
          .toStrictEqual(["openai/gpt-5", "anthropic/claude-opus-4"]);
        expect(list.querySelector('[data-all-models-row="openai/gpt-5"]')!.textContent).toContain("openai");
        expect(list.querySelector('[data-all-models-row="openai/gpt-5"]')!.textContent).not.toContain("Default");
        click(list.querySelector<HTMLElement>('[data-all-models-row="anthropic/claude-opus-4"]')!);
        await settleRounds();
        expect(document.querySelector('[data-slot="model-editor"]')?.getAttribute("aria-label")).toBe("Edit claude-opus-4");
      }
    );
  });

  test("a provider not saved yet is checked with what it has: its models are listed to pick from before anything is saved", async () => {
    const probes: Array<Record<string, unknown>> = [];
    await withFetch(
      (call) => {
        if (call.url === api.settingsProviderProbeModels) {
          probes.push(JSON.parse(String(call.init!.body)) as Record<string, unknown>);
          return jsonResponse({ ok: true, providerType: "custom", source: "live", models: [{ id: "gw-chat-1", input: ["text"] }] });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        return others(call);
      },
      async (calls) => {
        render();
        await settleRounds();
        await addProvider();
        typeInto(input(page()!, "Base URL")!, "https://gw.example/v1");
        typeInto(input(page()!, "API key")!, "sk-test");
        click(button(page()!, "Check")!);
        await settleRounds();
        expect(probes).toStrictEqual([{ type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test" }]);
        expect(calls.some(isProviderCreate)).toBe(false);
        const picker = document.querySelector<HTMLElement>('[data-slot="add-models-panel"]')!;
        expect(picker.textContent).toContain("It works — pick the models to add");
        expect(picker.querySelector('[data-catalog-item="gw-chat-1"]')).not.toBeNull();
      }
    );
  });

  test("a failed reorder restores only the prior order and keeps in-flight connection edits", async () => {
    let rejectOrder!: (res: Response) => void;
    await withFetch(
      (call) => {
        if (call.url === api.settingsProviderOrder && call.init?.method === "PUT") {
          return new Promise<Response>((resolve) => { rejectOrder = resolve; });
        }
        if (isConfig(call)) {
          return jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() }));
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await open("anthropic");
        // Move anthropic up via Provider actions -> Move up while editing its name in flight.
        await openMenu();
        click(menuItem("Move up")!);
        await settleRounds();

        // While PUT /order is in flight, edit the provider's name.
        typeInto(input(page()!, "Provider name")!, "Unsaved Rename");
        expect(input(page()!, "Provider name")?.value).toBe("Unsaved Rename");

        // Now fail the reorder request.
        rejectOrder(jsonResponse({ ok: false, error: "reorder failed" }, 500));
        await settleRounds();

        // Stacked detail page surfaces the reorder error right away, and draft edits stay intact.
        expect(container!.querySelector('[data-slot="inline-error"]')?.textContent).toContain("Couldn't save the order.");
        expect(input(page()!, "Provider name")?.value).toBe("Unsaved Rename");
        await back();
        expect(Array.from(container!.querySelectorAll<HTMLElement>("[data-provider-row]")).map((el) => el.getAttribute("data-provider-row")))
          .toEqual(["openai", "anthropic"]);
      }
    );
  });

  test("a stale draft probe finishing after a newer connection check does not overwrite its catalog", async () => {
    const resolvers: Array<(res: Response) => void> = [];
    await withFetch(
      (call) => {
        if (call.url === api.settingsProviderProbeModels) {
          return new Promise<Response>((resolve) => { resolvers.push(resolve); });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await addProvider();
        typeInto(input(page()!, "Base URL")!, "https://first.example/v1");
        typeInto(input(page()!, "API key")!, "sk-first");
        click(button(page()!, "Check")!);
        await settleRounds();
        expect(resolvers).toHaveLength(1);

        // Change URL while first check is still pending, then start a second check.
        typeInto(input(page()!, "Base URL")!, "https://second.example/v1");
        click(button(page()!, "Check")!);
        await settleRounds();
        expect(resolvers).toHaveLength(2);

        // Resolve the newer second check first, then resolve the stale first check last.
        resolvers[1]!(jsonResponse({ ok: true, providerType: "custom", source: "live", models: [{ id: "second-model", input: ["text"] }] }));
        await settleRounds();
        resolvers[0]!(jsonResponse({ ok: true, providerType: "custom", source: "live", models: [{ id: "stale-first-model", input: ["text"] }] }));
        await settleRounds();

        const picker = document.querySelector<HTMLElement>('[data-slot="add-models-panel"]')!;
        expect(picker !== null).toBe(true);
        expect(picker.querySelector('[data-catalog-item="second-model"]') !== null).toBe(true);
        expect(picker.querySelector('[data-catalog-item="stale-first-model"]') === null).toBe(true);
      }
    );
  });

  test("in split layout without a provider param, moving the initially selected provider down keeps it selected", async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 880 });
    let providers: Record<string, ProviderFixture> = { openai: openaiFixture(), anthropic: anthropicFixture() };
    try {
      await withFetch(
        (call) => {
          if (isOrderPut(call)) {
            const ids = (JSON.parse(String(call.init!.body)) as { ids: string[] }).ids;
            providers = Object.fromEntries(ids.map((id) => [id, providers[id]!]));
            return jsonResponse({ ok: true, config: mockConfig(providers) });
          }
          if (isConfig(call)) return jsonResponse(mockConfig(providers));
          return others(call);
        },
        async () => {
          render("/settings?tab=providers");
          await settleRounds();
          expect(container!.querySelector('[data-slot="providers-pane"]')?.getAttribute("data-layout")).toBe("split");
          expect(page()!.querySelector("h2")?.textContent).toBe("openai");

          await openMenu();
          click(menuItem("Move down")!);
          await settleRounds();

          // Rail order flipped, while the detail pane stays on openai instead of jumping to anthropic.
          expect(groupRows("api")).toStrictEqual(["anthropic", "openai"]);
          expect(page()!.querySelector("h2")?.textContent).toBe("openai");
        }
      );
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "clientWidth", desc);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  test("checking a draft on endpoint B after A succeeded does not expose A's catalog when B fails", async () => {
    await withFetch(
      (call) => {
        if (call.url === api.settingsProviderProbeModels) {
          const body = JSON.parse(String(call.init!.body)) as { baseURL?: string };
          if (body.baseURL === "https://a.example/v1") {
            return jsonResponse({ ok: true, providerType: "custom", source: "live", models: [{ id: "model-from-a", input: ["text"] }] });
          }
          return jsonResponse({
            ok: true,
            providerType: "custom",
            source: "configured",
            models: [],
            failure: { message: "401 Unauthorized", httpStatus: 401 }
          });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await addProvider();
        typeInto(input(page()!, "Base URL")!, "https://a.example/v1");
        typeInto(input(page()!, "API key")!, "sk-a");
        click(button(page()!, "Check")!);
        await settleRounds();
        expect(document.querySelector('[data-catalog-item="model-from-a"]') !== null).toBe(true);

        // Close the auto-opened picker dialog before switching back to Connection.
        click(button(document.querySelector('[data-slot="add-models-panel"]')!, "Skip for now")!);
        await settleRounds();

        // Switch back to Connection, point at failing endpoint B, and Check.
        click(page()!.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)')!);
        await settleRounds();
        typeInto(input(page()!, "Base URL")!, "https://b.example/v1");
        click(button(page()!, "Check")!);
        await settleRounds();
        expect(page()!.textContent).toContain("401 Unauthorized");

        // Opening Add models on Models tab must NOT show A's stale models.
        click(page()!.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(1)')!);
        await settleRounds();
        if (!document.querySelector('[data-slot="add-models-panel"]')) {
          click(button(page()!, "Add models")!);
          await settleRounds();
        }
        expect(document.querySelector('[data-catalog-item="model-from-a"]') === null).toBe(true);
      }
    );
  });

  test("arrow-key reordering on a rail drag handle keeps focus on the handle across persistence", async () => {
    let resolveOrder!: (res: Response) => void;
    let providers: Record<string, ProviderFixture> = { openai: openaiFixture(), anthropic: anthropicFixture() };
    await withFetch(
      (call) => {
        if (isOrderPut(call)) {
          const ids = (JSON.parse(String(call.init!.body)) as { ids: string[] }).ids;
          providers = Object.fromEntries(ids.map((id) => [id, providers[id]!]));
          return new Promise<Response>((resolve) => {
            resolveOrder = resolve;
          });
        }
        if (isConfig(call)) return jsonResponse(mockConfig(providers));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        const handle = () => container!.querySelector<HTMLButtonElement>('button[aria-label="Reorder anthropic"]')!;
        act(() => { handle().focus(); });
        expect(document.activeElement === handle()).toBe(true);

        act(() => {
          handle().dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
        });
        await settleRounds();
        // While PUT /order is still in flight, the handle stays mounted and focused (aria-disabled).
        expect(handle().getAttribute("aria-disabled")).toBe("true");
        expect(document.activeElement === handle()).toBe(true);

        resolveOrder(jsonResponse({ ok: true, config: mockConfig(providers) }));
        await settleRounds();
        expect(handle().getAttribute("aria-disabled")).toBeNull();
        expect(document.activeElement === handle()).toBe(true);
        expect(groupRows("api")).toStrictEqual(["anthropic", "openai"]);

        // Coarse pointers hide the left grip handle and rely on long-press drag instead.
        expect(handle().className.split(/\s+/)).toContain("pointer-coarse:hidden");
        expect(handle().className.split(/\s+/)).not.toContain("pointer-coarse:w-11");
      }
    );
  });

  test("editing a draft URL during a probe and returning to the original URL clears the stale checking state", async () => {
    let resolveProbe!: (res: Response) => void;
    await withFetch(
      (call) => {
        if (call.url === api.settingsProviderProbeModels) {
          return new Promise<Response>((resolve) => {
            resolveProbe = resolve;
          });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await addProvider();
        typeInto(input(page()!, "Base URL")!, "https://a.example/v1");
        typeInto(input(page()!, "API key")!, "sk-a");
        click(button(page()!, "Check")!);
        await settleRounds();
        expect(button(page()!, "Checking…")?.disabled).toBe(true);

        // Edit URL to B before probe A resolves, then resolve probe A (discarded).
        typeInto(input(page()!, "Base URL")!, "https://b.example/v1");
        resolveProbe(jsonResponse({ ok: true, providerType: "custom", source: "live", models: [{ id: "m-a", input: ["text"] }] }));
        await settleRounds();

        // Returning URL to A must leave Check enabled, not stuck on Checking….
        typeInto(input(page()!, "Base URL")!, "https://a.example/v1");
        await settleRounds();
        expect(button(page()!, "Check")?.disabled).toBe(false);
        expect(button(page()!, "Checking…")).toBeUndefined();
      }
    );
  });

  test("switching between Models and Connection tabs preserves an open model editor draft", async () => {
    await withFetch(
      (call) => (isConfig(call) ? jsonResponse(mockConfig({ proxy: proxyFixture(true) })) : others(call)),
      async () => {
        render();
        await settleRounds();
        const opened = await open("proxy", "Models");
        click(opened.querySelector<HTMLButtonElement>('[data-model-row="model-a"] button[aria-expanded]')!);
        await settleRounds();
        const editor = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
        const radioOf = (name: string) =>
          Array.from(editor().querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((el) => el.textContent?.includes(name))!;
        click(radioOf("Messages"));
        expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");

        // Switch to Connection tab, then back to Models: editor stays open with Messages selected.
        click(Array.from(page()!.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.startsWith("Connection"))!);
        await settleRounds();
        expect(page()!.querySelector('[data-slot="provider-models-panel"]')?.hasAttribute("hidden")).toBe(true);
        click(Array.from(page()!.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.startsWith("Models"))!);
        await settleRounds();
        expect(page()!.querySelector('[data-slot="provider-models-panel"]')?.hasAttribute("hidden")).toBe(false);
        expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");
      }
    );
  });

  test("crossing the 680px split/stacked breakpoint preserves an open model editor draft", async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origRO = globalThis.ResizeObserver;
    let width = 520;
    const observers: Array<() => void> = [];
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
    globalThis.ResizeObserver = class {
      private cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this as unknown as ResizeObserver);
      }
      observe() { observers.push(this.cb); }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      await withFetch(
        (call) => (isConfig(call) ? jsonResponse(mockConfig({ proxy: proxyFixture(true) })) : others(call)),
        async () => {
          render("/settings?tab=providers&provider=proxy");
          await settleRounds();
          expect(container!.querySelector('[data-slot="providers-pane"]')?.getAttribute("data-layout")).toBe("stacked");
          click(page()!.querySelector<HTMLButtonElement>('[data-model-row="model-a"] button[aria-expanded]')!);
          await settleRounds();
          const editor = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
          const radioOf = (name: string) =>
            Array.from(editor().querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((el) => el.textContent?.includes(name))!;
          click(radioOf("Messages"));
          expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");

          // Cross stacked -> split (880px): editor stays mounted with Messages selected.
          width = 880;
          act(() => { for (const cb of observers) cb(); });
          await settleRounds();
          expect(container!.querySelector('[data-slot="providers-pane"]')?.getAttribute("data-layout")).toBe("split");
          expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");

          // Cross split -> stacked (520px): draft still intact.
          width = 520;
          act(() => { for (const cb of observers) cb(); });
          await settleRounds();
          expect(container!.querySelector('[data-slot="providers-pane"]')?.getAttribute("data-layout")).toBe("stacked");
          expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");
        }
      );
    } finally {
      globalThis.ResizeObserver = origRO;
      if (desc) Object.defineProperty(HTMLElement.prototype, "clientWidth", desc);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  test("implicit desktop selection without a provider param preserves open model drafts when shrinking below 680px", async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origRO = globalThis.ResizeObserver;
    let width = 880;
    const observers: Array<() => void> = [];
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
    globalThis.ResizeObserver = class {
      private cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this as unknown as ResizeObserver);
      }
      observe() { observers.push(this.cb); }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      await withFetch(
        (call) => (isConfig(call) ? jsonResponse(mockConfig({ proxy: proxyFixture(true), anthropic: anthropicFixture() })) : others(call)),
        async () => {
          render("/settings?tab=providers");
          await settleRounds();
          expect(container!.querySelector('[data-slot="providers-pane"]')?.getAttribute("data-layout")).toBe("split");
          const splitRailList = container!.querySelector<HTMLElement>('[data-slot="provider-rail-list"]')!;
          expect(splitRailList.className).toContain("overflow-y-auto");
          expect(splitRailList.className).toContain("overscroll-contain");
          click(page()!.querySelector<HTMLButtonElement>('[data-model-row="model-a"] button[aria-expanded]')!);
          await settleRounds();
          const editor = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
          const radioOf = (name: string) =>
            Array.from(editor().querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((el) => el.textContent?.includes(name))!;
          click(radioOf("Messages"));
          expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");

          // Shrink split -> stacked without an explicit ?provider= param: editor stays mounted with draft intact.
          width = 520;
          act(() => { for (const cb of observers) cb(); });
          await settleRounds();
          expect(container!.querySelector('[data-slot="providers-pane"]')?.getAttribute("data-layout")).toBe("stacked");
          expect(page()!.querySelector("h2")?.textContent).toBe("proxy");
          expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");

          // Clicking ‹ Providers returns to the stacked list without trapping mobile touch scroll.
          await back();
          expect(page() === null).toBe(true);
          expect(row("proxy") !== null).toBe(true);
          const stackedRailList = container!.querySelector<HTMLElement>('[data-slot="provider-rail-list"]')!;
          expect(stackedRailList.className).not.toContain("overflow-y-auto");
          expect(stackedRailList.className).not.toContain("overscroll-contain");
        }
      );
    } finally {
      globalThis.ResizeObserver = origRO;
      if (desc) Object.defineProperty(HTMLElement.prototype, "clientWidth", desc);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  test("rail navigation is locked while a model save is in flight so a failed save stays visible with its draft", async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 880 });
    let resolvePatch!: (res: Response) => void;
    try {
      await withFetch(
        (call) => {
          if (providerMutationId(call, "PATCH")) {
            return new Promise<Response>((resolve) => { resolvePatch = resolve; });
          }
          if (isConfig(call)) {
            return jsonResponse(mockConfig({ proxy: proxyFixture(true), anthropic: anthropicFixture() }));
          }
          return others(call);
        },
        async () => {
          render("/settings?tab=providers&provider=proxy");
          await settleRounds();
          click(page()!.querySelector<HTMLButtonElement>('[data-model-row="model-a"] button[aria-expanded]')!);
          await settleRounds();
          const editor = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
          const radioOf = (name: string) =>
            Array.from(editor().querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((el) => el.textContent?.includes(name))!;
          click(radioOf("Messages"));
          click(button(editor(), "Save")!);
          await settleRounds();

          // Attempting to switch providers in the rail while saving is ignored.
          expect(row("anthropic")?.hasAttribute("disabled")).toBe(true);
          click(row("anthropic")!);
          await settleRounds();
          expect(page()!.querySelector("h2")?.textContent).toBe("proxy");

          // When the save fails, the error and draft remain visible and navigation unlocks.
          resolvePatch(jsonResponse({ ok: false, error: "write denied" }, 500));
          await settleRounds();
          expect(editor().textContent).toContain("write denied");
          expect(radioOf("Messages").getAttribute("aria-checked")).toBe("true");
          expect(row("anthropic")?.hasAttribute("disabled")).toBe(false);
        }
      );
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "clientWidth", desc);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });
});

describe("a provider's page", () => {
  test("Check asks for a fresh check; it waits for a save while the connection has unsaved changes", async () => {
    await withFetch(
      (call) => isConfig(call) ? jsonResponse(mockConfig({ openai: openaiFixture() })) : others(call),
      async (calls) => {
        render();
        await settleRounds();
        const opened = await open("openai");
        click(button(opened, "Check")!);
        await settleRounds();
        expect(checksIn(calls).at(-1)).toEqual(["openai", 0]);
        expect(opened.textContent).toContain("Ready — the key works and 3 models are listed.");
        // Waiting for a save, the button says so itself: a title on a
        // disabled button shows to no pointer and no touch. Each connection
        // edit makes it wait; undone, Check is back.
        const waiting = () => {
          const check = buttonsOf(page()!).find((el) => ["Check", "Save to check"].includes(el.textContent?.trim() ?? ""))!;
          return [check.textContent?.trim(), check.disabled, check.hasAttribute("title")];
        };
        const address = inputWithValue(page()!, "https://api.openai.com/v1")!;
        typeInto(address, "https://proxy.example/v1");
        expect(waiting()).toEqual(["Save to check", true, false]);
        typeInto(address, "https://api.openai.com/v1");
        expect(waiting()).toEqual(["Check", false, false]);
        click(button(page()!, "Replace")!);
        typeInto(input(page()!, "API key")!, "sk-new");
        expect(waiting()).toEqual(["Save to check", true, false]);
        click(button(page()!, "Cancel")!);
        expect(waiting()).toEqual(["Check", false, false]);
        click(button(page()!, "Remove")!);
        expect(waiting()).toEqual(["Save to check", true, false]);
        click(button(page()!, "Undo")!);
        expect(waiting()).toEqual(["Check", false, false]);
      }
    );
  });

  test("a Kilo provider's Organization ID is part of what a check reads: edited, Check waits for a save", async () => {
    await withFetch(
      (call) => isConfig(call)
        ? jsonResponse(mockConfig({ kilo: { type: "kilo", baseURL: "", organizationId: "org-1", models: [{ id: "kilo-auto", input: ["text"] }], apiKeyConfigured: true } }))
        : others(call),
      async () => {
        render();
        await settleRounds();
        const opened = await open("kilo");
        typeInto(input(opened, "Organization ID")!, "org-2");
        expect(button(page()!, "Save to check")?.disabled).toBe(true);
      }
    );
  });

  test("a failed check says why under the header", async () => {
    await withFetch(
      (call) => {
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        if (call.url.endsWith("/check")) {
          return jsonResponse({ ok: true, providerName: "openai", result: "failed", httpStatus: 401, message: "401 Unauthorized: bad key", checkedAt: READY.checkedAt });
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        expect(row("openai")!.textContent).toContain("Check failed");
        const opened = await open("openai");
        expect(opened.textContent).toContain("Check failed — 401 Unauthorized: bad key. Checked");
      }
    );
  });

  test("a Refresh that fails keeps the list shown", async () => {
    await withFetch(
      (call) => {
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture() }));
        if (call.url.endsWith("/check")) return others(call);
        if (call.url.includes("refresh=1")) return jsonResponse({ ok: false, error: "upstream unreachable" }, 502);
        return jsonResponse({ ...emptyCatalog(), source: "live", models: [{ id: "gpt-6", input: ["text"] }] });
      },
      async () => {
        render();
        await settleRounds();
        await open("openai", "Models");
        click(button(page()!, "Add models")!);
        await settleRounds();
        const panel = () => document.querySelector('[data-slot="add-models-panel"]')!;
        click(button(panel(), "Refresh")!);
        await settleRounds();
        expect(panel().textContent).toContain("Listed by openai.");
        expect(panel().textContent).toContain("gpt-6");
      }
    );
  });

  test("a provider whose models are in use cannot be removed: its menu says what uses them", async () => {
    await withFetch(
      (call) => isConfig(call) ? jsonResponse(mockConfig({ proxy: proxyFixture(true) }, "proxy/model-a", "proxy/model-b")) : others(call),
      async () => {
        render();
        await settleRounds();
        await open("proxy");
        await openMenu();
        expect(menuItem("Remove provider…")!.getAttribute("data-disabled")).not.toBeNull();
        expect(document.querySelector('[data-slot="remove-blocked"]')?.textContent)
          .toBe("In use by Routing (default model) and Memory embeddings. Change those first.");
      }
    );
  });

  test("Remove provider… is in the page's menu, asks first, deletes via DELETE, and leaves for the list", async () => {
    const deleted: string[] = [];
    await withFetch(
      (call) => {
        const deleteId = providerMutationId(call, "DELETE");
        if (deleteId) {
          deleted.push(deleteId);
          return providerDeletedResponse(deleteId, { anthropic: anthropicFixture() });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await open("openai");
        expect(button(page()!, "Remove provider") === undefined).toBe(true);
        await openMenu();
        click(menuItem("Remove provider…")!);
        await settleRounds();
        click(button(document.querySelector('[role="dialog"]')!, "Remove")!);
        await settleRounds();
        expect(deleted).toEqual(["openai"]);
        expect(page() === null).toBe(true);
        expect(new URLSearchParams(search).get("provider")).toBeNull();
        expect(rows().map((el) => el.dataset.providerRow)).toStrictEqual(["anthropic"]);
      }
    );
  });
});

describe("new providers", () => {
  test("a draft provider whose display name matches an existing legacy provider id does not inherit its routing uses or block model removal", async () => {
    const legacyOpenai = {
      ...openaiFixture(),
      name: "Work OpenAI",
      models: [{ id: "gpt-4.1-mini", input: ["text"] }]
    };
    await withFetch(
      (call) => isConfig(call) ? jsonResponse(mockConfig({ openai: legacyOpenai }, "openai/gpt-4.1-mini", "openai/gpt-4.1-mini")) : others(call),
      async () => {
        render();
        await settleRounds();
        await addProvider("OpenAI API");
        expect(input(page()!, "Provider name")?.value).toBe("openai");
        await showTab("Models");
        const modelRow = page()!.querySelector<HTMLElement>('[data-model-row="gpt-4.1-mini"]')!;
        expect(modelRow.textContent).not.toContain("Default");
        expect(modelRow.textContent).not.toContain("Memory");
        // Turned off, it disables without being blocked (nothing uses this draft's model),
        // and Remove model inside its editor removes it cleanly.
        const toggle = modelRow.querySelector<HTMLButtonElement>('[role="switch"]')!;
        click(toggle);
        await settleRounds();
        expect(page()!.querySelector('[data-model-row="gpt-4.1-mini"]')?.getAttribute("data-disabled")).toBe("true");
        expect(page()!.querySelector('[data-slot="model-in-use"]') === null).toBe(true);
        click(page()!.querySelector<HTMLButtonElement>('[data-model-row="gpt-4.1-mini"] button[aria-expanded]')!);
        await settleRounds();
        const editorEl = document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
        expect(editorEl.querySelector('[data-slot="model-used-by"]') === null).toBe(true);
        const removeBtn = buttonsOf(editorEl).find((el) => el.textContent?.trim() === "Remove model")!;
        expect(removeBtn.disabled).toBe(false);
        click(removeBtn);
        await settleRounds();
        expect(page()!.querySelector('[data-model-row="gpt-4.1-mini"]') === null).toBe(true);
      }
    );
  });

});

describe("one write at a time", () => {
  test("while one provider's save is in flight, another's Save and Remove are locked; after it, the other saves on the fresh baseline", async () => {
    let resolveFirstPatch: ((response: Response) => void) | null = null;
    const patches: Array<{ id: string; body: { baseURL?: string } }> = [];
    await withFetch(
      (call) => {
        const patchId = providerMutationId(call, "PATCH");
        if (patchId) {
          patches.push({ id: patchId, body: JSON.parse(String(call.init!.body)) as { baseURL?: string } });
          if (patches.length === 1) return new Promise<Response>((resolve) => { resolveFirstPatch = resolve; });
          return providerSavedResponse(patchId, {
            openai: openaiFixture("https://alt-a.example/v1"),
            anthropic: { ...anthropicFixture(), baseURL: "https://alt-b.example/v1" }
          });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        const a = await open("openai");
        typeInto(inputWithValue(a, "https://api.openai.com/v1")!, "https://alt-a.example/v1");
        click(saveButton()!);
        await settleRounds();
        expect(button(saveBar()!, "Saving…")!.disabled).toBe(true);
        await back();
        const b = await open("anthropic");
        typeInto(inputWithValue(b, "https://api.anthropic.com/v1")!, "https://alt-b.example/v1");
        expect(saveButton()!.disabled).toBe(true);
        await openMenu();
        expect(menuItem("Remove provider…")!.getAttribute("data-disabled")).not.toBeNull();
        act(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        await settleRounds();

        await act(async () => {
          resolveFirstPatch!(providerSavedResponse("openai", { openai: openaiFixture("https://alt-a.example/v1"), anthropic: anthropicFixture() }));
        });
        await settleRounds();
        const bSave = saveButton()!;
        expect(bSave.disabled).toBe(false);
        click(bSave);
        await settleRounds();
        expect(patches.map((p) => [p.id, p.body.baseURL])).toEqual([
          ["openai", "https://alt-a.example/v1"],
          ["anthropic", "https://alt-b.example/v1"]
        ]);
      }
    );
  });
});

describe("errors", () => {
  test("a failed ChatGPT sign-in reads Couldn't sign in., the reason below", async () => {
    const signedOut = { ...codexFixture(), auth: { status: "missing", configured: false } };
    await withFetch(
      (call) => {
        if (call.url === api.codexAuthStart) return jsonResponse({ ok: false, error: "ChatGPT sign-in could not listen for its callback: EADDRINUSE" }, 500);
        return isConfig(call) ? jsonResponse(mockConfig({ codex: signedOut })) : others(call);
      },
      async () => {
        render();
        await settleRounds();
        const opened = await open("codex");
        expect(opened.textContent).toContain("Not signed in");
        click(button(opened, "Continue with ChatGPT")!);
        await settleRounds();
        expect(footerError(saveBar())).toEqual({ message: "Couldn't sign in.", detail: "ChatGPT sign-in could not listen for its callback: EADDRINUSE" });
      }
    );
  });

  test("a failed ChatGPT sign-out reads Couldn't sign out., the reason below", async () => {
    await withFetch(
      (call) => {
        if (call.url === api.codexAuthLogout) return jsonResponse({ ok: false, error: "auth profile is locked" }, 500);
        return isConfig(call) ? jsonResponse(mockConfig({ codex: codexFixture() })) : others(call);
      },
      async () => {
        render();
        await settleRounds();
        const opened = await open("codex");
        click(button(opened, "Sign out")!);
        await settleRounds();
        expect(footerError(saveBar())).toEqual({ message: "Couldn't sign out.", detail: "auth profile is locked" });
      }
    );
  });

  test("a removal the server refuses reads Couldn't remove this provider., the server's text below, and stays on the page", async () => {
    await withFetch(
      (call) => {
        if (providerMutationId(call, "DELETE")) return jsonResponse({ ok: false, error: "HTTP 500" }, 500);
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await open("openai");
        await openMenu();
        click(menuItem("Remove provider…")!);
        await settleRounds();
        click(button(document.querySelector('[role="dialog"]')!, "Remove")!);
        await settleRounds();
        expect(page()?.querySelector('[data-slot="provider-title"]')?.textContent).toBe("openai");
        expect(footerError(saveBar())).toEqual({ message: "Couldn't remove this provider.", detail: "HTTP 500" });
      }
    );
  });

  test("a 409 removal with blocking references surfaces every reference clearly and stays on the page", async () => {
    await withFetch(
      (call) => {
        if (providerMutationId(call, "DELETE")) {
          return jsonResponse({
            ok: false,
            error: "Provider is still referenced by: Voice provider, Web search (Perplexity)",
            references: ["Voice provider", "Web search (Perplexity)"]
          }, 409);
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ prv_voice1: { ...openaiFixture(), name: "Voice OpenAI" } }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await open("prv_voice1");
        await openMenu();
        click(menuItem("Remove provider…")!);
        await settleRounds();
        click(button(document.querySelector('[role="dialog"]')!, "Remove")!);
        await settleRounds();
        expect(page()?.querySelector('[data-slot="provider-title"]')?.textContent).toBe("Voice OpenAI");
        expect(footerError(saveBar())).toEqual({
          message: "Couldn't remove this provider.",
          detail: "In use by Voice provider, Web search (Perplexity). Change those first."
        });
      }
    );
  });
});

// A ChatGPT plan saved before its first sign-in has no models: the sign-in's
// listed models are saved with it, and the first becomes the default model
// when none is set. The page sends only the listed models (models.planModels);
// the server merges them into the config as it is when the save lands.
describe("a ChatGPT sign-in's models", () => {
  type SentProvider = { type: string; baseURL?: string; models: Array<{ id: string; input?: string[] }> };
  type Patch = { models: { default?: { model: string }; providers?: Record<string, SentProvider>; planModels?: { provider: string; models: string[] } } };
  type Saved = { providers: Record<string, ProviderFixture>; defaultModel: string };
  const SIGNED_OUT = { status: "missing", configured: false, accountId: "", email: "" };
  const SIGNED_IN = { status: "authenticated", configured: true, accountId: "acc", email: "dev@example.com" };
  const emptyPlan = (): ProviderFixture => ({ ...codexFixture(), models: [], auth: SIGNED_OUT });

  /** The server's merge of a sign-in's models: only into a ChatGPT plan that
   *  has none, and the first as the default only when none is set. */
  function applyPlanModels(saved: Saved, plan: { provider: string; models: string[] }) {
    const ids = Array.from(new Set(plan.models.map((id) => id.trim())));
    const target = saved.providers[plan.provider] as { type?: string; models?: unknown[] } | undefined;
    if (ids.length === 0 || target?.type !== "codex" || (target.models?.length ?? 0) > 0) return;
    saved.providers = { ...saved.providers, [plan.provider]: { ...target, models: ids.map((id) => ({ id, input: ["text", "image"], supportsReasoning: true })) } };
    if (!saved.defaultModel) saved.defaultModel = `${plan.provider}/${ids[0]}`;
  }

  /** A Settings server that keeps what is saved, and a ChatGPT sign-in whose
   *  status lists `listed`. `gate` holds a save's answer until it resolves. */
  function planServer(initial: Record<string, ProviderFixture>, defaultModel: string, listed: string[]) {
    const saved: Saved = { providers: structuredClone(initial), defaultModel };
    const posts: Patch[] = [];
    const server = {
      posts,
      saved,
      gate: null as ((body: Patch) => Promise<void>) | null,
      /** A save made elsewhere (another tab, another section). */
      savedElsewhere(change: (saved: Saved) => void) {
        change(saved);
      },
      handler: async (call: FetchCall): Promise<Response> => {
        if (call.url === api.codexAuthStart) return jsonResponse({ ok: true, opened: true, url: "https://auth.openai.com/x", requestId: "req1" });
        if (call.url.includes("req1")) {
          saved.providers = { ...saved.providers, codex: { ...saved.providers.codex, auth: SIGNED_IN } };
          return jsonResponse({ ok: true, status: "authenticated", providerName: "codex", email: "dev@example.com", accountId: "acc", models: listed });
        }
        const patchId = providerMutationId(call, "PATCH");
        if (patchId) {
          const sent = JSON.parse(String(call.init!.body)) as SentProvider;
          const body: Patch = { models: { providers: { [patchId]: sent } } };
          posts.push(body);
          await server.gate?.(body);
          saved.providers = {
            ...saved.providers,
            [patchId]: {
              ...saved.providers[patchId],
              ...(sent.type ? { type: sent.type } : {}),
              ...(sent.baseURL !== undefined ? { baseURL: sent.baseURL } : {}),
              ...(sent.models ? { models: sent.models.map((model) => ({ id: model.id, input: model.input ?? ["text"] })) } : {})
            }
          };
          return providerSavedResponse(patchId, saved.providers, saved.defaultModel);
        }
        if (!isConfig(call)) return others(call);
        if (isPost(call)) {
          const body = JSON.parse(String(call.init!.body)) as Patch;
          posts.push(body);
          await server.gate?.(body);
          if (body.models.providers) {
            saved.providers = Object.fromEntries(Object.entries(body.models.providers).map(([name, sent]) => [name, {
              ...saved.providers[name],
              type: sent.type,
              ...(sent.baseURL !== undefined ? { baseURL: sent.baseURL } : {}),
              models: sent.models.map((model) => ({ id: model.id, input: model.input ?? ["text"] }))
            }]));
          }
          if (body.models.default) saved.defaultModel = body.models.default.model;
          if (body.models.planModels) applyPlanModels(saved, body.models.planModels);
        }
        return jsonResponse(mockConfig(saved.providers, saved.defaultModel));
      }
    };
    return server;
  }

  /** Continue with ChatGPT on the codex page; the status poll answers after 1.5 s. */
  async function startSignIn(): Promise<void> {
    const opened = await open("codex");
    click(button(opened, "Continue with ChatGPT")!);
    await settleRounds();
  }

  async function wait(ms: number): Promise<void> {
    await act(async () => { await Bun.sleep(ms); });
    await settleRounds();
  }

  const planPatch = (models: string[]): Patch => ({ models: { planModels: { provider: "codex", models } } });
  const savedIds = (saved: Saved, name: string) => (saved.providers[name]?.models as Array<{ id: string }> | undefined)?.map((model) => model.id);
  // Another provider's save on its way when the sign-in finishes: the models
  // are sent after it, and the next save, built on the cards as the answer
  // left them, keeps them.
  test("a sign-in that finishes while another provider saves waits for it and undoes none of it", async () => {
    const server = planServer({ openai: openaiFixture(), codex: emptyPlan() }, "", ["gpt-5.5", "gpt-5.4"]);
    let release!: () => void;
    server.gate = (body) => body.models.providers?.openai?.baseURL === "https://proxy.example/v1"
      ? new Promise<void>((resolve) => { release = resolve; })
      : Promise.resolve();
    await withFetch(server.handler, async () => {
      render();
      await settleRounds();
      await startSignIn();
      await back();
      const opened = await open("openai");
      typeInto(inputWithValue(opened, "https://api.openai.com/v1")!, "https://proxy.example/v1");
      click(saveButton()!);
      await settleRounds();
      // The sign-in finishes while that save is on its way: nothing more is sent.
      await wait(1700);
      expect(server.posts).toHaveLength(1);
      server.gate = null;
      await act(async () => { release(); });
      await wait(300);
      expect(server.posts).toHaveLength(2);
      expect(server.posts[1]).toStrictEqual(planPatch(["gpt-5.5", "gpt-5.4"]));
      expect([server.saved.providers.openai!.baseURL, savedIds(server.saved, "codex"), server.saved.defaultModel])
        .toStrictEqual(["https://proxy.example/v1", ["gpt-5.5", "gpt-5.4"], "codex/gpt-5.5"]);
      // A later save of the other provider patches only openai, leaving codex's seeded models intact.
      typeInto(inputWithValue(page()!, "https://proxy.example/v1")!, "https://proxy.example/v2");
      click(saveButton()!);
      await settleRounds();
      expect(server.posts).toHaveLength(3);
      expect(server.posts[2]!.models.providers!.openai!.baseURL).toBe("https://proxy.example/v2");
      expect(savedIds(server.saved, "codex")).toStrictEqual(["gpt-5.5", "gpt-5.4"]);
    });
  });
});
test("Codex CLI provider picker pills stay relatively positioned for touch hit targets and select each provider", async () => {
  await withFetch(
    (call) => {
      if (isConfig(call)) {
        return jsonResponse(
          mockConfig({
            "codex-cli": {
              type: "acp",
              baseURL: "",
              models: [],
              apiKeyConfigured: false,
              acp: {
                preset: "codex",
                command: "codex",
                args: ["app-server", "--listen", "stdio://"],
                modelProvider: "openai"
              }
            }
          })
        );
      }
      if (call.url.endsWith("/api/settings/providers/probe-models")) {
        return jsonResponse({
          ok: true,
          providerType: "acp",
          source: "live",
          models: [{ id: "gpt-6.2-sol", input: ["text", "image"] }],
          listedCount: 1,
          codexProviders: [
            { id: "openai", name: "OpenAI", isDefault: true },
            { id: "gateway-1", name: "Custom Gateway" },
            { id: "openrouter", name: "openrouter" }
          ]
        });
      }
      return others(call);
    },
    async () => {
      render();
      await settleRounds();
      const opened = await open("codex-cli");
      click(button(opened, "Detect")!);
      await settleRounds();

      const picks = page()!.querySelector('[data-slot="codex-provider-picks"]');
      expect(picks).not.toBeNull();
      const pills = Array.from(picks!.querySelectorAll("button"));
      expect(pills).toHaveLength(3);
      for (const pill of pills) {
        const tokens = pill.className.split(/\s+/);
        expect(tokens).toContain("hit");
        expect(tokens).toContain("relative");
      }

      const providerInput = input(page()!, "Codex model provider")!;
      expect(providerInput.value).toBe("openai");
      click(pills[1]!);
      expect(providerInput.value).toBe("gateway-1");
      expect(pills[1]!.getAttribute("aria-pressed")).toBe("true");
      click(pills[2]!);
      expect(providerInput.value).toBe("openrouter");
      expect(pills[2]!.getAttribute("aria-pressed")).toBe("true");
    }
  );
});

test("ChatGPT Use link starts without auto-opening a browser, keeps validation errors inline, and completes via pasted callback URL or cancels cleanly", async () => {
  const startBodies: Array<Record<string, unknown>> = [];
  const completeBodies: Array<Record<string, unknown>> = [];
  const cancelBodies: Array<Record<string, unknown>> = [];
  let signedIn = false;
  let savedModels: Array<{ id: string; input: string[] }> = [];

  await withFetch(
    (call) => {
      if (isConfig(call) && isPost(call)) {
        const body = JSON.parse(String(call.init?.body ?? "{}"));
        savedModels = (body.models?.planModels?.models ?? []).map((id: string) => ({ id, input: ["text", "image"] }));
        return jsonResponse(mockConfig({
          codex: {
            ...codexFixture(),
            models: savedModels,
            auth: { status: "authenticated", configured: true, email: "link@example.test", accountId: "acct_1" }
          }
        }));
      }
      if (isConfig(call)) {
        return jsonResponse(mockConfig({
          codex: {
            ...codexFixture(),
            models: savedModels,
            auth: signedIn
              ? { status: "authenticated", configured: true, email: "link@example.test", accountId: "acct_1" }
              : { status: "missing", configured: false }
          }
        }));
      }
      if (call.url === api.codexAuthStart) {
        startBodies.push(JSON.parse(String(call.init?.body ?? "{}")));
        return jsonResponse({ ok: true, status: "pending", opened: false, requestId: `req_${startBodies.length}`, url: "https://auth.openai.com/manual-link" });
      }
      if (call.url.startsWith("/api/settings/auth/codex/status")) {
        return jsonResponse({ ok: true, status: "pending", providerName: "codex", startedAt: "2026-12-08T00:00:00.000Z" });
      }
      if (call.url === api.codexAuthCancel) {
        cancelBodies.push(JSON.parse(String(call.init?.body ?? "{}")));
        return jsonResponse({ ok: true, cancelled: true });
      }
      if (call.url === api.codexAuthComplete) {
        const payload = JSON.parse(String(call.init?.body ?? "{}"));
        completeBodies.push(payload);
        if (!String(payload.callbackUrl).includes("code=good")) {
          return jsonResponse({ ok: false, error: "That callback link does not match this sign-in attempt." }, 400);
        }
        signedIn = true;
        return jsonResponse({
          ok: true,
          status: "authenticated",
          providerName: "codex",
          email: "link@example.test",
          accountId: "acct_1",
          models: ["gpt-5.5"]
        });
      }
      return others(call);
    },
    async () => {
      render();
      await settleRounds();
      const opened = await open("codex");

      // Start via Use link -> openBrowser: false, pending panel visible with callback input expanded.
      click(button(opened, "Use link")!);
      await settleRounds();
      expect(startBodies[0]).toEqual({ providerName: "codex", openBrowser: false });
      expect(opened.querySelector('[data-slot="codex-auth-url"]')?.textContent).toBe("https://auth.openai.com/manual-link");

      // Cancel closes the panel and notifies the server without raising an error.
      click(button(opened, "Cancel")!);
      await settleRounds();
      expect(cancelBodies).toEqual([{ requestId: "req_1" }]);
      expect(opened.querySelector('[data-slot="codex-pending-panel"]') === null).toBe(true);
      expect(footerError(saveBar()) === null).toBe(true);

      // Start again, submit a bad callback URL -> inline error stays in panel; then submit valid URL -> authenticated.
      click(button(opened, "Use link")!);
      await settleRounds();
      const input = opened.querySelector<HTMLInputElement>('[data-slot="codex-callback-input"]')!;
      typeInto(input, "http://127.0.0.1:1455/auth/callback?code=bad");
      click(opened.querySelector<HTMLButtonElement>('[data-slot="codex-callback-submit"]')!);
      await settleRounds();
      expect(opened.querySelector('[data-slot="codex-callback-error"]')?.textContent).toContain("does not match");
      expect(opened.querySelector('[data-slot="codex-pending-panel"]') !== null).toBe(true);

      typeInto(input, "http://127.0.0.1:1455/auth/callback?code=good&state=s1");
      click(opened.querySelector<HTMLButtonElement>('[data-slot="codex-callback-submit"]')!);
      await settleRounds();
      expect(completeBodies).toHaveLength(2);
      expect(opened.querySelector('[data-slot="codex-pending-panel"]') === null).toBe(true);
      expect(opened.textContent).toContain("link@example.test");
      expect(opened.textContent).toContain("Signed in with ChatGPT.");
    }
  );
});

test("ChatGPT Cancel keeps the session and polling alive when the server refuses cancellation during an in-flight callback", async () => {
  let signedIn = false;
  let pollCalls = 0;
  let savedModels: Array<{ id: string; input: string[] }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const pollTimers: Array<() => void> = [];
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 1500) {
      pollTimers.push(() => cb(...args));
      return pollTimers.length as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(cb, ms, ...args);
  }) as typeof setTimeout;

  try {
    await withFetch(
      (call) => {
        if (isConfig(call) && isPost(call)) {
          const body = JSON.parse(String(call.init?.body ?? "{}"));
          savedModels = (body.models?.planModels?.models ?? []).map((id: string) => ({ id, input: ["text", "image"] }));
          return jsonResponse(mockConfig({
            codex: {
              ...codexFixture(),
              models: savedModels,
              auth: { status: "authenticated", configured: true, email: "race@example.test", accountId: "acct_race" }
            }
          }));
        }
        if (isConfig(call)) {
          return jsonResponse(mockConfig({
            codex: {
              ...codexFixture(),
              models: savedModels,
              auth: signedIn
                ? { status: "authenticated", configured: true, email: "race@example.test", accountId: "acct_race" }
                : { status: "missing", configured: false }
            }
          }));
        }
        if (call.url === api.codexAuthStart) {
          return jsonResponse({ ok: true, status: "pending", opened: true, requestId: "req_race", url: "https://auth.openai.com/race" });
        }
        if (call.url === api.codexAuthCancel) {
          return jsonResponse({ ok: true, cancelled: false, status: { status: "pending", providerName: "codex", startedAt: "2026-12-08T00:00:00.000Z" } });
        }
        if (call.url.startsWith("/api/settings/auth/codex/status")) {
          pollCalls += 1;
          signedIn = true;
          return jsonResponse({
            ok: true,
            status: "authenticated",
            providerName: "codex",
            email: "race@example.test",
            accountId: "acct_race",
            models: ["gpt-5.5"]
          });
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        const opened = await open("codex");
        click(button(opened, "Continue with ChatGPT")!);
        await settleRounds();

        // User clicks Cancel while callback exchange is already in flight.
        click(button(opened, "Cancel")!);
        await settleRounds();

        // Session must NOT be discarded; panel switches to "Completing sign-in…" until poll settles.
        expect(opened.querySelector('[data-slot="codex-pending-panel"]') !== null).toBe(true);
        expect(opened.querySelector('[data-slot="codex-pending-panel"]')?.textContent).toContain("Completing sign-in…");

        // Trigger the still-active poll timer -> authentication finishes cleanly.
        expect(pollTimers.length).toBeGreaterThan(0);
        pollTimers.shift()!();
        await settleRounds();

        expect(pollCalls).toBe(1);
        expect(opened.querySelector('[data-slot="codex-pending-panel"]') === null).toBe(true);
        expect(opened.textContent).toContain("race@example.test");
        expect(savedModels.map((m) => m.id)).toEqual(["gpt-5.5"]);
      }
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a retired ChatGPT sign-in still saves its models if a concurrent poll rejects before /cancel returns authenticated", async () => {
  let resolveCancel!: (res: Response) => void;
  let rejectPoll!: (err: Error) => void;
  const savedPlanPayloads: Array<{ provider: string; models: string[] }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const pollTimers: Array<() => void> = [];
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 1500) {
      pollTimers.push(() => cb(...args));
      return pollTimers.length as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(cb, ms, ...args);
  }) as typeof setTimeout;

  try {
    await withFetch(
      (call) => {
        if (isConfig(call) && isPost(call)) {
          const body = JSON.parse(String(call.init?.body ?? "{}"));
          if (body.models?.planModels) savedPlanPayloads.push(body.models.planModels);
          return jsonResponse(mockConfig({
            "codex-a": { ...codexFixture(), models: [{ id: "gpt-5.5", input: ["text", "image"] }] },
            "codex-b": { ...codexFixture(), models: [] }
          }));
        }
        if (isConfig(call)) {
          return jsonResponse(mockConfig({
            "codex-a": { ...codexFixture(), models: [], auth: { status: "missing", configured: false } },
            "codex-b": { ...codexFixture(), models: [], auth: { status: "missing", configured: false } }
          }));
        }
        if (call.url === api.codexAuthStart) {
          const body = JSON.parse(String(call.init?.body ?? "{}"));
          return jsonResponse({
            ok: true,
            status: "pending",
            opened: false,
            requestId: `req_${body.providerName}`,
            url: `https://auth.openai.com/${body.providerName}`
          });
        }
        if (call.url.includes("req_codex-a") && call.url.includes("/status")) {
          return new Promise<Response>((_resolve, reject) => { rejectPoll = reject; });
        }
        if (call.url === api.codexAuthCancel) {
          return new Promise<Response>((resolve) => { resolveCancel = resolve; });
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        const pageA = await open("codex-a");
        click(button(pageA, "Use link")!);
        await settleRounds();

        // Start poll for codex-a, then navigate to codex-b and start sign-in there (retires codex-a).
        expect(pollTimers.length).toBeGreaterThan(0);
        pollTimers.shift()!();
        await settleRounds();
        click(button(pageA, "Providers")!);
        await settleRounds();
        const pageB = await open("codex-b");
        click(button(pageB, "Use link")!);
        await settleRounds();

        // Poll rejects while /cancel is in flight, then /cancel returns authenticated.
        rejectPoll(new Error("transient disconnect"));
        await settleRounds();
        resolveCancel(jsonResponse({
          ok: true,
          cancelled: false,
          status: {
            status: "authenticated",
            providerName: "codex-a",
            email: "a@example.test",
            accountId: "acct_a",
            models: ["gpt-5.5"]
          }
        }));
        await settleRounds();

        expect(savedPlanPayloads).toEqual([{ provider: "codex-a", models: ["gpt-5.5"] }]);
        expect(pageB.querySelector('[data-slot="codex-auth-url"]')?.textContent).toBe("https://auth.openai.com/codex-b");
      }
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

async function selectOption(scope: ParentNode, ariaLabel: string, optionLabel: string): Promise<void> {
  const trigger = scope.querySelector<HTMLButtonElement>(`[aria-label="${ariaLabel}"]`)!;
  act(() => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    trigger.click();
  });
  await settleRounds();
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (el) => el.textContent?.trim() === optionLabel
  );
  if (!option) throw new Error(`Select option not found: ${optionLabel}`);
  click(option);
  await settleRounds();
}

describe("per-provider proxy UI", () => {
  test("saves custom SOCKS5 proxy, strips saved credentials after save, preserves them on unrelated edits, and supports removing or switching to direct/system", async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentProvider: ProviderFixture = openaiFixture();

    await withFetch(
      (call) => {
        const patchId = providerMutationId(call, "PATCH");
        if (patchId === "openai") {
          const body = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
          patchBodies.push(body);
          if (body.proxy === "") {
            currentProvider = { ...currentProvider, proxy: undefined, proxyAuthConfigured: false };
          } else if (body.proxy === "direct") {
            currentProvider = { ...currentProvider, proxy: "direct", proxyAuthConfigured: false };
          } else if (typeof body.proxy === "string") {
            const hasAuth = body.proxy.includes("@");
            const clean = hasAuth ? body.proxy.replace(/\/\/[^@]+@/, "//") : body.proxy;
            currentProvider = { ...currentProvider, proxy: clean, proxyAuthConfigured: hasAuth };
          }
          if (typeof body.baseURL === "string") {
            currentProvider = { ...currentProvider, baseURL: body.baseURL };
          }
          return providerSavedResponse("openai", { openai: currentProvider });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ openai: currentProvider }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        const opened = await open("openai");

        // Switch to Custom proxy and enter credentials.
        await selectOption(opened, "Proxy mode", "Custom proxy");
        const proxyInput = input(opened, "Proxy URL");
        expect(proxyInput !== null).toBe(true);
        // Editing proxy marks connection dirty so Check asks to save first.
        expect(button(opened, "Save to check") !== undefined).toBe(true);
        typeInto(proxyInput!, "socks5://alice:s3cr3t@127.0.0.1:1080");
        await settleRounds();

        click(saveButton()!);
        await settleRounds();

        expect(patchBodies[0]?.proxy).toBe("socks5://alice:s3cr3t@127.0.0.1:1080");
        // Saved response scrubs credentials out of the input and shows the preserved-credentials hint.
        expect(input(page()!, "Proxy URL")!.value).toBe("socks5://127.0.0.1:1080");
        expect(page()!.textContent).toContain("Saved credentials kept; include user:pass@ to replace.");
        expect(page()!.textContent).not.toContain("s3cr3t");

        // Editing Base URL omits proxy so saved credentials stay intact.
        typeInto(input(page()!, "Base URL")!, "https://api.example.com/v1");
        await settleRounds();
        click(saveButton()!);
        await settleRounds();
        expect(patchBodies[1]?.proxy).toBeUndefined();
        expect(page()!.textContent).toContain("Saved credentials kept; include user:pass@ to replace.");

        // Removing credentials sends the sanitized URL so the server strips userinfo.
        click(button(page()!, "Remove credentials")!);
        await settleRounds();
        expect(page()!.textContent).toContain("Saved proxy credentials will be removed on save.");
        click(saveButton()!);
        await settleRounds();
        expect(patchBodies[2]?.proxy).toBe("socks5://127.0.0.1:1080");
        expect(page()!.textContent).not.toContain("Saved proxy credentials");

        // Switching to Direct sends "direct" and hides Proxy URL; switching back to System sends "".
        await selectOption(page()!, "Proxy mode", "Direct (no proxy)");
        expect(input(page()!, "Proxy URL") === null).toBe(true);
        click(saveButton()!);
        await settleRounds();
        expect(patchBodies[3]?.proxy).toBe("direct");

        await selectOption(page()!, "Proxy mode", "System default");
        click(saveButton()!);
        await settleRounds();
        expect(patchBodies[4]?.proxy).toBe("");
      }
    );
  });

  test("ChatGPT plan passes unsaved proxy override to codex OAuth start and blocks invalid custom proxy URLs", async () => {
    const startBodies: Array<Record<string, unknown>> = [];
    await withFetch(
      (call) => {
        if (isConfig(call)) {
          return jsonResponse(mockConfig({
            codex: { ...codexFixture(), auth: { status: "missing", configured: false } }
          }));
        }
        if (call.url === api.codexAuthStart) {
          startBodies.push(JSON.parse(String(call.init?.body ?? "{}")));
          return jsonResponse({
            ok: true,
            status: "pending",
            opened: false,
            requestId: "req_proxy_codex",
            url: "https://auth.openai.com/proxy-codex"
          });
        }
        if (call.url === api.codexAuthCancel) return jsonResponse({ ok: true, cancelled: true });
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        const opened = await open("codex");

        await selectOption(opened, "Proxy mode", "Custom proxy");
        // Empty custom URL blocks OAuth start with an inline error.
        click(button(opened, "Use link")!);
        await settleRounds();
        expect(startBodies).toHaveLength(0);
        expect(footerError(saveBar())?.message).toContain("Proxy URL is required");

        // Valid SOCKS5 URL is forwarded to /api/settings/auth/codex/start.
        typeInto(input(page()!, "Proxy URL")!, "socks5h://127.0.0.1:1080");
        await settleRounds();
        click(button(page()!, "Use link")!);
        await settleRounds();
        expect(startBodies).toEqual([{ providerName: "codex", openBrowser: false, proxy: "socks5h://127.0.0.1:1080" }]);
      }
    );
  });
});

describe("sign-in before manual save", () => {
  test("a new ChatGPT plan auto-saves on Continue with ChatGPT, starts sign-in, and keeps the saved provider on cancel", async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    const codexStartBodies: Array<Record<string, unknown>> = [];
    let cancelled = false;
    let providers: Record<string, ProviderFixture> = {};

    await withFetch(
      (call) => {
        if (isConfig(call)) return jsonResponse(mockConfig(providers));
        if (isProviderCreate(call)) {
          const body = JSON.parse(String(call.init!.body)) as Record<string, unknown>;
          createdBodies.push(body);
          providers = {
            ...providers,
            prv_codex_new: {
              name: body.name,
              type: "codex",
              baseURL: "",
              proxy: body.proxy,
              serviceTier: body.serviceTier ?? "",
              billing: body.billing ?? "plan",
              models: [],
              apiKeyConfigured: false,
              auth: { status: "missing", configured: false }
            }
          };
          return providerSavedResponse("prv_codex_new", providers);
        }
        if (call.url === api.codexAuthStart) {
          codexStartBodies.push(JSON.parse(String(call.init!.body)) as Record<string, unknown>);
          return jsonResponse({
            ok: true,
            opened: true,
            url: "https://auth.openai.com/authorize?state=new1",
            requestId: "req_new_1"
          });
        }
        if (call.url === api.codexAuthCancel) {
          cancelled = true;
          return jsonResponse({ ok: true, cancelled: true });
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await addProvider("ChatGPT plan");

        const continueBtn = button(page()!, "Continue with ChatGPT")!;
        const useLinkBtn = button(page()!, "Use link")!;
        expect(continueBtn.disabled).toBe(false);
        expect(useLinkBtn.disabled).toBe(false);
        expect(page()!.textContent).toContain("Not signed in");

        typeInto(input(page()!, "Provider name")!, "Work ChatGPT");
        await selectOption(page()!, "Proxy mode", "Custom proxy");
        typeInto(input(page()!, "Proxy URL")!, "http://127.0.0.1:7890");

        click(button(page()!, "Continue with ChatGPT")!);
        await settleRounds();

        expect(createdBodies).toHaveLength(1);
        expect(createdBodies[0]).toMatchObject({
          name: "Work ChatGPT",
          type: "codex",
          proxy: "http://127.0.0.1:7890"
        });
        expect(codexStartBodies).toStrictEqual([{ providerName: "prv_codex_new" }]);
        expect(search).toContain("provider=prv_codex_new");
        expect(page()!.textContent).toContain("Browser opened — waiting for sign-in");

        // Cancelling sign-in keeps the newly saved provider so the user can retry without re-creating it.
        click(button(page()!, "Cancel")!);
        await settleRounds();
        expect(cancelled).toBe(true);
        expect(search).toContain("provider=prv_codex_new");
        expect(button(page()!, "Continue with ChatGPT")!.disabled).toBe(false);

        click(button(page()!, "Use link")!);
        await settleRounds();
        expect(createdBodies).toHaveLength(1);
        expect(codexStartBodies).toStrictEqual([
          { providerName: "prv_codex_new" },
          { providerName: "prv_codex_new", openBrowser: false }
        ]);
      }
    );
  });

});

describe("0-model provider guidance", () => {
  const runCindySignInTest = async (existingModels: Array<{ id: string; input: string[] }>) => {
    let signedIn = false;
    const makeProviders = (): Record<string, ProviderFixture> => ({
      cindy: {
        name: "Cindy",
        type: "cindy",
        baseURL: "",
        billing: "plan",
        models: existingModels,
        apiKeyConfigured: false,
        cindyAuth: signedIn
          ? { status: "authenticated", configured: true, displayName: "alex", kind: "personal", realm: "cn" }
          : { status: "missing", configured: false }
      }
    });
    await withFetch(
      (call) => {
        if (isConfig(call)) return jsonResponse(mockConfig(makeProviders()));
        if (call.url.startsWith(api.cindyAuthProviders("cn", "cindy").split("?")[0]!)) {
          return jsonResponse({ ok: true, providers: { region: "cn", phone: true, email: false, social: [], emailRequiresCaptcha: false } });
        }
        if (call.url === api.cindyAuthPhoneSend) return jsonResponse({ ok: true, sent: true });
        if (call.url === api.cindyAuthPhoneVerify) {
          signedIn = true;
          return jsonResponse({ ok: true, status: "authenticated", providerName: "cindy", realm: "cn", kind: "personal", displayName: "alex", email: "", orgName: "", accountTier: "", models: ["anthropic/claude-opus-4-7"] });
        }
        if (call.url.startsWith(api.settingsProviderModels("cindy"))) {
          return jsonResponse({
            ok: true,
            providerName: "cindy",
            providerType: "cindy",
            source: "plan",
            cached: false,
            models: [{ id: "anthropic/claude-opus-4-7", input: ["text", "image"], supportsReasoning: true }]
          });
        }
        if (call.url.startsWith(api.cindyBalance("cindy"))) {
          return jsonResponse({
            ok: true,
            balance: { kind: "personal", available: "100", planCredits: "100", purchasedCredits: "0", promotionalCredits: "0", accountTier: "pro" }
          });
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();
        await open("cindy");
        click(button(page()!, "Sign in to Cindy")!);
        await settleRounds();
        const authDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        typeInto(authDialog.querySelector<HTMLInputElement>('input[type="tel"]')!, "13800138000");
        click(button(authDialog, "Send code")!);
        await settleRounds();
        typeInto(authDialog.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!, "123456");
        const form = authDialog.querySelector<HTMLFormElement>("form")!;
        act(() => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
        await settleRounds(8);
      }
    );
  };

  test("Cindy phone sign-in auto-opens Select models when 0 models are configured", async () => {
    await runCindySignInTest([]);
    // The Models tab auto-opens the picker dialog above the empty list.
    const picker = document.querySelector<HTMLElement>('[data-slot="add-models-panel"]');
    expect(picker).not.toBeNull();
    expect(picker!.textContent).toContain("Select models");
    expect(picker!.textContent).toContain("Pick models to enable for Cindy.");
    expect(picker!.textContent).toContain("anthropic/claude-opus-4-7");
    expect(button(picker!, "Skip for now")).toBeDefined();
  });

  test("Codex app-server provider exposes Client ID under collapsible Advanced section and saves acp.clientName", async () => {
    const codexAcpFixture = (clientName?: string) => ({
      type: "acp",
      baseURL: "",
      billing: "plan",
      models: [{ id: "gpt-6.2-sol", input: ["text", "image"], supportsReasoning: true }],
      apiKeyConfigured: false,
      acp: {
        preset: "codex",
        command: "codex",
        args: ["app-server", "--listen", "stdio://"],
        modelProvider: "openai",
        ...(clientName ? { clientName } : {})
      }
    });
    const agyAcpFixture = () => ({
      type: "acp",
      baseURL: "",
      billing: "plan",
      models: [{ id: "gemini-3-pro", input: ["text", "image"], supportsReasoning: true }],
      apiKeyConfigured: false,
      acp: {
        preset: "agy",
        command: "agy",
        args: ["acp", "--stdio"],
        appDataDir: "mandate-acp"
      }
    });
    let savedClientName: string | undefined;
    const patches: Array<{ acp?: { clientName?: string } }> = [];

    await withFetch(
      (call) => {
        const patchId = providerMutationId(call, "PATCH");
        if (patchId) {
          const body = JSON.parse(String(call.init!.body)) as { acp?: { clientName?: string } };
          patches.push(body);
          const next = body.acp?.clientName?.trim();
          savedClientName = next && next !== "mandate" ? next : undefined;
          return providerSavedResponse(patchId, {
            codex_cli: codexAcpFixture(savedClientName),
            agy_cli: agyAcpFixture()
          });
        }
        if (isConfig(call)) {
          return jsonResponse(
            mockConfig({
              codex_cli: codexAcpFixture(savedClientName),
              agy_cli: agyAcpFixture()
            })
          );
        }
        return others(call);
      },
      async () => {
        render();
        await settleRounds();

        // Non-Codex ACP providers do not show the Codex Advanced section.
        const agyOpened = await open("agy_cli");
        expect(button(agyOpened, "Advanced")).toBeUndefined();
        await back();

        // Codex app-server provider shows collapsed Advanced section with default Client ID summary.
        const opened = await open("codex_cli");
        const advToggle = Array.from(opened.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
          b.textContent?.includes("Advanced")
        );
        expect(advToggle).toBeDefined();
        expect(advToggle!.getAttribute("aria-expanded")).toBe("false");
        expect(advToggle!.textContent).toContain("Client ID: mandate");
        expect(input(opened, "Codex client ID")).toBeNull();

        // Expanding reveals the Client ID field; editing marks unsaved & disables Check until saved.
        click(advToggle!);
        const clientIdInput = input(page()!, "Codex client ID");
        expect(clientIdInput).not.toBeNull();
        expect(clientIdInput!.value).toBe("");

        typeInto(clientIdInput!, "custom-client-42");
        expect(button(page()!, "Save to check")?.disabled).toBe(true);
        expect(saveBar()!.textContent).toContain("Unsaved changes");

        click(saveButton()!);
        await settleRounds();

        expect(patches).toHaveLength(1);
        expect(patches[0]!.acp?.clientName).toBe("custom-client-42");
        expect(input(page()!, "Codex client ID")?.value).toBe("custom-client-42");
        expect(saveBar()?.textContent ?? "").not.toContain("Unsaved changes");
        expect(button(page()!, "Check")?.disabled).toBe(false);
      }
    );
  });
});

describe("mobile Providers UX polish", () => {
  const withMobileViewport = async (run: () => Promise<void>) => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width: 767px") || query.includes("pointer: coarse"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false
    })) as typeof window.matchMedia;
    try {
      await run();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  };

  test("mobile rail omits drag handles and Reorder toggle, supports 350ms long-press drag reorder without blocking swipes, and merges stacked detail top bar", async () => {
    let providers: Record<string, ProviderFixture> = {
      openai: openaiFixture(),
      anthropic: anthropicFixture()
    };
    const orders: string[][] = [];
    const groupRows = (group: "acp" | "api") =>
      Array.from(container!.querySelectorAll<HTMLElement>(`[data-slot="provider-rail-group"][data-group="${group}"] [data-provider-row]`)).map((el) => el.dataset.providerRow);
    const dispatchTouch = (target: EventTarget, type: "touchstart" | "touchmove" | "touchend", x: number, y: number) => {
      const event = new window.TouchEvent(type, { bubbles: true, cancelable: true });
      const point = { identifier: 1, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y, target };
      const list = type === "touchend" ? [] : [point];
      Object.defineProperty(event, "touches", { configurable: true, value: list });
      Object.defineProperty(event, "targetTouches", { configurable: true, value: list });
      Object.defineProperty(event, "changedTouches", { configurable: true, value: [point] });
      target.dispatchEvent(event);
    };
    const mockRailRects = () => {
      const items = Array.from(container!.querySelectorAll<HTMLElement>('[data-slot="provider-rail-group"][data-group="api"] [data-rail-item]'));
      items.forEach((item, index) => {
        const top = index * 56;
        Object.defineProperty(item, "getBoundingClientRect", {
          configurable: true,
          value: () => ({ x: 0, y: top, left: 0, top, width: 340, height: 52, right: 340, bottom: top + 52, toJSON: () => ({}) })
        });
      });
      return items;
    };

    await withMobileViewport(() =>
      withFetch(
        (call) => {
          if (call.url === api.settingsProviderOrder && call.init?.method === "PUT") {
            const ids = (JSON.parse(String(call.init.body)) as { ids: string[] }).ids;
            orders.push(ids);
            providers = Object.fromEntries(ids.map((id) => [id, providers[id]!]));
            return jsonResponse({ ok: true, config: mockConfig(providers) });
          }
          if (isConfig(call)) return jsonResponse(mockConfig(providers));
          return others(call);
        },
        async () => {
          render();
          await settleRounds();

          // Mobile browsing: no left drag handles and no explicit Reorder mode toggle.
          expect(container!.querySelectorAll("[data-drag-handle]").length).toBe(0);
          expect(container!.querySelector('[data-slot="provider-reorder-toggle"]') === null).toBe(true);

          // Quick touch swipe (<350ms) does not reorder providers.
          const items = mockRailRects();
          const secondRow = items[1]!.querySelector<HTMLElement>("[data-provider-row]")!;
          act(() => {
            dispatchTouch(secondRow, "touchstart", 120, 80);
            dispatchTouch(secondRow, "touchmove", 120, 10);
            dispatchTouch(secondRow, "touchend", 120, 10);
          });
          await settleRounds();
          expect(orders).toStrictEqual([]);
          expect(groupRows("api")).toStrictEqual(["openai", "anthropic"]);

          // Holding a provider row for >=350ms activates touch drag and reorders vertically on release.
          act(() => {
            dispatchTouch(secondRow, "touchstart", 120, 80);
          });
          const deadline = Date.now() + 800;
          while (Date.now() < deadline && container!.querySelector('[data-dragging="true"]') === null) {
            await act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 40));
            });
          }
          expect(container!.querySelector('[data-dragging="true"]') !== null).toBe(true);
          act(() => {
            dispatchTouch(secondRow, "touchmove", 120, 10);
          });
          act(() => {
            dispatchTouch(secondRow, "touchend", 120, 10);
          });
          // Wait for dnd-kit's 50ms post-drag document click guard to detach.
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 70));
          });
          await settleRounds();
          expect(orders).toStrictEqual([["anthropic", "openai"]]);
          expect(groupRows("api")).toStrictEqual(["anthropic", "openai"]);

          // Opening a provider merges Back + Check + Actions into one stacked top bar.
          const opened = await open("anthropic");
          const mobileBar = opened.querySelector('[data-slot="provider-mobile-bar"]');
          expect(mobileBar !== null).toBe(true);
          expect(mobileBar!.textContent).toContain("Providers");
          expect(mobileBar!.textContent).toContain("Check");
          expect(mobileBar!.querySelector('[aria-label="Provider actions"]') !== null).toBe(true);
        }
      )
    );
  });

  test("narrow desktop window with fine pointer keeps left drag handles for mouse reordering", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width: 767px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false
    })) as typeof window.matchMedia;
    try {
      await withFetch(
        (call) => (isConfig(call) ? jsonResponse(mockConfig({ openai: openaiFixture(), anthropic: anthropicFixture() })) : others(call)),
        async () => {
          render();
          await settleRounds();
          expect(container!.querySelectorAll("[data-drag-handle]").length).toBe(2);
        }
      );
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});

describe("subscription quota auto-pause UI (1B)", () => {
  test("saves provider default threshold on Connection tab and per-model custom/off override on Models tab while hiding controls on API providers", async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    let agyProvider: ProviderFixture = {
      type: "acp",
      baseURL: "",
      apiKeyConfigured: true,
      acp: { preset: "agy", command: "agy", args: ["--experimental-acp", "--app-data-dir", "mandate-acp"], appDataDir: "mandate-acp" },
      quotaPauseBelowPercent: 20,
      models: [
        { id: "gemini-4-neon", input: ["text", "image"], supportsReasoning: true },
        { id: "gemini-4-flash", input: ["text", "image"], supportsReasoning: true, quotaPauseBelowPercent: 0 }
      ]
    };
    const openaiProvider = openaiFixture();
    const agyQuotaEntry = {
      providerId: "agy",
      providerName: "agy",
      status: "ok" as const,
      groupName: "Gemini Models",
      buckets: [
        { id: "5h", name: "5-hour limit", window: "5h", remainingFraction: 0.78, remainingPercent: 78, resetAt: null },
        { id: "7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.14, remainingPercent: 14, resetAt: null }
      ],
      fetchedAt: "2026-12-18T03:00:00.000Z",
      cached: false
    };

    await withFetch(
      (call) => {
        if (call.url.startsWith(api.settingsAcpQuotas())) {
          return jsonResponse({ ok: true, providers: [agyQuotaEntry] });
        }
        const patchId = providerMutationId(call, "PATCH");
        if (patchId === "agy") {
          const body = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
          patchBodies.push(body);
          if (Object.hasOwn(body, "quotaPauseBelowPercent")) {
            agyProvider = {
              ...agyProvider,
              quotaPauseBelowPercent: typeof body.quotaPauseBelowPercent === "number" ? body.quotaPauseBelowPercent : undefined
            };
          }
          if (Array.isArray(body.models)) {
            agyProvider = { ...agyProvider, models: body.models as ProviderFixture["models"] };
          }
          return providerSavedResponse("agy", { agy: agyProvider, openai: openaiProvider });
        }
        if (isConfig(call)) return jsonResponse(mockConfig({ agy: agyProvider, openai: openaiProvider }));
        return others(call);
      },
      async () => {
        render();
        await settleRounds();

        // Non-quota provider (openai) does not show Quota protection on Connection tab.
        const openaiPage = await open("openai");
        expect(openaiPage.querySelector('[data-slot="provider-quota-protection"]') === null).toBe(true);
        click(button(openaiPage, "Providers")!);
        await settleRounds();

        // Quota-capable provider (agy) shows Quota protection on Connection tab with threshold ticks.
        const agyPage = await open("agy");
        const quotaSection = agyPage.querySelector('[data-slot="provider-quota-protection"]');
        expect(quotaSection !== null).toBe(true);
        expect(agyPage.querySelectorAll('[data-slot="quota-threshold-tick"]').length).toBeGreaterThanOrEqual(2);

        // Change account default threshold from 20% to 15% using preset chip and save.
        const chip15 = button(quotaSection!, "15%");
        expect(chip15 !== undefined).toBe(true);
        click(chip15!);
        await settleRounds();
        const saveBtn = saveButton();
        expect(saveBtn !== undefined).toBe(true);
        click(saveBtn!);
        await settleRounds();
        expect(patchBodies.at(-1)?.quotaPauseBelowPercent).toBe(15);

        // Switch to Models tab: gemini-4-neon (14% < 15%) shows Paused badge; gemini-4-flash (0 = off) shows No quota limit.
        const modelsTab = Array.from(agyPage.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) =>
          el.textContent?.includes("Models")
        );
        expect(modelsTab !== undefined).toBe(true);
        click(modelsTab!);
        await settleRounds();

        const neonRow = agyPage.querySelector<HTMLElement>('[data-model-row="gemini-4-neon"]');
        const flashRow = agyPage.querySelector<HTMLElement>('[data-model-row="gemini-4-flash"]');
        expect(neonRow?.textContent).toContain("Paused (14%)");
        expect(flashRow?.textContent).toContain("No quota limit");

        // Open gemini-4-neon editor, switch to Custom threshold, pick 10%, and save.
        click(neonRow!.querySelector<HTMLButtonElement>('button[aria-expanded]')!);
        await settleRounds();
        const editorPanel = document.querySelector<HTMLElement>('[data-slot="model-editor"]')!;
        const editor = editorPanel.querySelector<HTMLElement>('[data-slot="model-quota-pause"]');
        expect(editor !== null).toBe(true);
        const customBtn = Array.from(editor!.querySelectorAll<HTMLButtonElement>("button")).find((el) =>
          el.textContent?.includes("Custom threshold")
        );
        expect(customBtn !== undefined).toBe(true);
        click(customBtn!);
        await settleRounds();
        click(button(editor!, "10%")!);
        await settleRounds();
        click(button(editorPanel, "Save")!);
        await settleRounds();

        const lastModelsPatch = patchBodies.at(-1)?.models as Array<{ id: string; quotaPauseBelowPercent?: number }>;
        expect(lastModelsPatch.find((m) => m.id === "gemini-4-neon")?.quotaPauseBelowPercent).toBe(10);
        expect(lastModelsPatch.find((m) => m.id === "gemini-4-flash")?.quotaPauseBelowPercent).toBe(0);
      }
    );
  });
});
