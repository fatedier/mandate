import { afterEach, expect, test } from "bun:test";
import { type ReactNode } from "react";
import { SettingsPage } from "@/routes/settings/SettingsPage";
import { useUIStore } from "@/store/ui";
import type { SettingsConfigResponse } from "@shared/settings";
import { runCleanups } from "./helpers/cleanup.js";
import { jsonResponse, withFetch } from "./helpers/fetch.js";
import { mount, type Mounted, settleRounds } from "./helpers/mount.js";

let view: Mounted | null = null;
const initialUiState = useUIStore.getState();

afterEach(() => {
  // Unmount before the UI store the sidebar reads is reset under it.
  runCleanups();
  useUIStore.setState(initialUiState, true);
});

function render(node: ReactNode, path = "/settings"): HTMLElement {
  view = mount(node, { path });
  return view.host;
}

/** Only the fields the shell + panes read on mount. */
function mockConfig(): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: { model: "openai/gpt-5", reasoningEffort: "medium", modelFallbacks: [] },
      providers: {
        openai: {
          type: "openai",
          baseURL: "https://api.openai.com/v1",
          models: [{ id: "gpt-5", input: ["text"] }],
          apiKeyConfigured: true
        }
      }
    },
    agent: {
      preferences: "",
      modelOverrides: { manager: false, worker: false },
      managerModel: { model: "openai/gpt-5", reasoningEffort: "medium" },
      managerModelFallbacks: [],
      workerModel: { model: "openai/gpt-5", reasoningEffort: "medium" },
      workerModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
}

async function withConfigFetch(run: () => Promise<void>, status = 200): Promise<void> {
  await withFetch(() => (status === 200 ? jsonResponse(mockConfig()) : jsonResponse({ ok: false }, status)), run);
}

test("Settings frame width is identical across form and wide sections", async () => {
  await withConfigFetch(async () => {
    const a = render(<SettingsPage />, "/settings?tab=general");
    await settleRounds();
    const widthA = (a.querySelector("div.mx-auto") as HTMLElement | undefined)?.style.maxWidth;
    view!.unmount();
    const b = render(<SettingsPage />, "/settings?tab=providers");
    await settleRounds();
    const widthB = (b.querySelector("div.mx-auto") as HTMLElement | undefined)?.style.maxWidth;
    expect(widthA).toBeTruthy();
    expect(widthA).toBe(widthB!);
  }, 500);
});
