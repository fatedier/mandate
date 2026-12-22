import { afterEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { api } from "@/lib/api-paths";
import { SettingsPage } from "@/routes/settings/SettingsPage";
import { useUIStore } from "@/store/ui";
import { useSettingsSearchStore } from "@/store/settings-search";
import type { SettingsConfigResponse } from "@shared/settings";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, withFetch } from "../helpers/fetch.js";
import { mount, settleUntil, settleRounds, typeInto } from "../helpers/mount.js";

let container: HTMLElement | null = null;

function render(node: ReactNode): void {
  container = mount(node).host;
}

/** Only the fields the shell + Providers/Routing/General panes read. */
function mockConfig(): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: {
        model: "openai/gpt-5",
        reasoningEffort: "medium",
        modelFallbacks: []
      },
      prices: { autoUpdate: true },
      providers: {
        openai: {
          type: "openai",
          baseURL: "https://api.openai.com/v1",
          models: [{ id: "gpt-5", input: ["text"] }],
          apiKeyConfigured: true
        }
      }
    },
    memory: { embedding: { model: "" } },
    agent: {
      preferences: "",
      compressionThresholdTokens: 200000,
      modelOverrides: { manager: false, worker: false, personal: false },
      managerModel: { model: "openai/gpt-5", reasoningEffort: "medium" },
      managerModelFallbacks: [],
      workerModel: { model: "openai/gpt-5", reasoningEffort: "medium" },
      workerModelFallbacks: [], personalModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, personalModelFallbacks: [],
      dreamModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, dreamModelFallbacks: [],
      extractionModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, extractionModelFallbacks: [],
      pageModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, pageModelFallbacks: [],
      personalAgentName: "",
      idleCompactionEnabled: true, idleCompactionLeadMinutes: 5, idleCompactionMinTokens: 200000,
      toolReviewEnabled: false, toolReviewRules: "",
      decisionModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModel: { model: "", reasoningEffort: "provider-default" }, judgementLlmModelFallbacks: []
    },
    retention: { chatMaxTableBytes: 1024 ** 3, chatToolResultHeadChars: 2000 }
  } as unknown as SettingsConfigResponse;
}

function buttonsOf(scope: HTMLElement): HTMLButtonElement[] {
  return Array.from(scope.getElementsByTagName("button")) as unknown as HTMLButtonElement[];
}

afterEach(() => {
  // Unmount before the sidebar flag the page reads is reset under it.
  runCleanups();
  container = null;
  act(() => useUIStore.setState({ sidebarCollapsed: false }));
});

let search = "";
function LocationProbe() {
  search = useLocation().search;
  return null;
}

describe("SettingsPage shell", () => {
  // Keys an input method uses to pick its candidates are not the search's:
  // they moved the mark, and Enter opened a match.
  test("keys pressed while an input method composes leave the matches alone", async () => {
    await withFetch(
      (call) => (call.url === api.settingsConfig ? jsonResponse(mockConfig()) : jsonResponse({ ok: true, models: [] })),
      async () => {
        render(
          <MemoryRouter initialEntries={["/settings"]}>
            <SettingsPage />
            <LocationProbe />
          </MemoryRouter>
        );
        await settleUntil(() => container!.querySelector('input[aria-label="Search settings"]') !== null, "the search box");
        const box = container!.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
        await typeInto(box, "model");
        const marked = () => [...container!.querySelectorAll('[role="option"]')].findIndex((o) => o.getAttribute("aria-selected") === "true");
        act(() => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", isComposing: true, bubbles: true })); });
        expect(marked()).toBe(0);
        act(() => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })); });
        await settleRounds();
        expect(box.value).toBe("model");
        // Composition over, the keys are the search's again.
        act(() => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
        expect(marked()).toBe(1);
      }
    );
  });

  // A provider's page belongs to Providers: another section, or a search
  // hit, leaves it rather than carrying ?provider= along.
  test("from a provider's page, another section drops it, and a search hit lands on the Providers list", async () => {
    act(() => useUIStore.setState({ sidebarCollapsed: true }));
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig) return jsonResponse(mockConfig());
        return jsonResponse({ ok: true, models: [] });
      },
      async () => {
        render(
          <MemoryRouter initialEntries={["/settings?tab=providers&provider=openai"]}>
            <SettingsPage />
            <LocationProbe />
          </MemoryRouter>
        );
        await settleUntil(() => Boolean(container!.querySelector('[data-slot="provider-page"]')), "provider page");
        act(() => buttonsOf(container!).find((el) => el.textContent === "Routing")!.click());
        await settleUntil(() => Boolean(container!.querySelector('[data-slot="routing-pane"]')), "Routing pane");
        expect(new URLSearchParams(search).get("provider")).toBeNull();

        act(() => buttonsOf(container!).find((el) => el.textContent === "Providers")!.click());
        await settleUntil(() => Boolean(container!.querySelector("[data-provider-row]")), "Providers list");
        act(() => container!.querySelector<HTMLElement>('[data-provider-row="openai"]')!.click());
        await settleUntil(() => Boolean(container!.querySelector('[data-slot="provider-page"]')), "provider page again");
        act(() => useSettingsSearchStore.getState().setQuery("Base URL"));
        await settleRounds();
        act(() => buttonsOf(container!).find((el) => (el.textContent ?? "").startsWith("Base URL"))!.click());
        await settleUntil(() => Boolean(container!.querySelector("[data-provider-row]")), "Providers list after the search");
        expect(new URLSearchParams(search).get("provider")).toBeNull();
      }
    );
  });

});
