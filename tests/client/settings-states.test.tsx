import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { api } from "@/lib/api-paths";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import { SettingsPage } from "@/routes/settings/SettingsPage";
import { SkillsPane } from "@/routes/settings/SkillsPane";
import type { SettingsConfigResponse } from "@shared/settings";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { jsonResponse, mockFetch, type FetchHandler } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";

/** Only the fields the shell and the General pane read. */
const CONFIG = {
  ok: true,
  restartRequired: false,
  models: {
    default: { model: "openai/gpt-5", reasoningEffort: "medium", modelFallbacks: [] },
    prices: { autoUpdate: true },
    providers: { openai: { type: "openai", baseURL: "https://api.openai.com/v1", models: [{ id: "gpt-5", input: ["text"] }], apiKeyConfigured: true } }
  },
  agent: {
    preferences: "", compressionThresholdTokens: 200000,
    modelOverrides: { manager: false, worker: false, personal: false },
    managerModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, managerModelFallbacks: [],
    workerModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, workerModelFallbacks: [], personalModel: { model: "openai/gpt-5", reasoningEffort: "medium" }, personalModelFallbacks: [],
    personalAgentName: "",
    idleCompactionEnabled: true, idleCompactionLeadMinutes: 5, idleCompactionMinTokens: 200000,
    toolReviewEnabled: false, toolReviewRules: "",
    decisionsModel: { model: "", reasoningEffort: "provider-default" }, decisionsModelFallbacks: [],
    toolReviewSecondLookModel: { model: "", reasoningEffort: "provider-default" }, toolReviewSecondLookModelFallbacks: []
  },
  retention: { chatMaxTableBytes: 1024 ** 3, chatToolResultHeadChars: 2000 }
} as unknown as SettingsConfigResponse;

async function render(entry: string, handler: FetchHandler) {
  mockFetch(handler);
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[entry]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <SettingsPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle(10);
  return host;
}
const has = (host: ParentNode, selector: string) => host.querySelector(selector) !== null;
const retryIn = (el: Element) => [...el.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
const failure = (host: ParentNode) => host.querySelector('[data-slot="inline-error"]')!;
const occurrences = (text: string, part: string) => text.split(part).length - 1;
/** The red card errors used to be: its own class, not the substring every
 *  Button carries for an invalid state. */
const redCard = (host: ParentNode) => [...host.querySelectorAll("*")].some((el) => el.classList.contains("border-destructive/40"));

test("while the settings load, the pane region is one Loading… line, not blank panes", async () => {
  const host = await render("/settings", ({ url }) => url === api.settingsConfig ? new Promise<Response>(() => {}) : jsonResponse({ ok: true, models: [] }));
  expect(host.querySelector('[data-slot="loading-line"]')!.textContent).toBe("Loading…");
  expect(host.textContent).not.toContain("Appearance");
});

test("settings that fail to load are the inline error, said once — not a red card, not again in the pane", async () => {
  let reads = 0;
  const host = await render("/settings?tab=providers", ({ url }) => {
    if (url !== api.settingsConfig) return jsonResponse({ ok: true, models: [] });
    reads += 1;
    return reads === 1 ? jsonResponse({ ok: false, error: "config unreadable" }, 500) : jsonResponse(CONFIG);
  });
  expect(failure(host).textContent).toContain("Couldn't load settings.");
  expect(failure(host).querySelector("p")!.textContent).toBe("config unreadable");
  expect(occurrences(host.textContent!, "config unreadable")).toBe(1);
  expect(redCard(host)).toBe(false);
  // No pane while the shell has no settings at all.
  expect(host.textContent).not.toContain("Add provider");
  await act(async () => { retryIn(failure(host)).click(); });
  await settle(10);
  expect(reads).toBe(2);
  expect(has(host, '[data-slot="inline-error"]')).toBe(false);
  expect(host.textContent).toContain("Add provider");
});

test("a refresh that fails keeps the panes and says they show the last loaded settings", async () => {
  let reads = 0;
  const host = await render("/settings", ({ url }) => {
    if (url !== api.settingsConfig) return jsonResponse({ ok: true, models: [] });
    reads += 1;
    return reads === 1 ? jsonResponse(CONFIG) : jsonResponse({ ok: false, error: "config unreadable" }, 500);
  });
  expect(host.textContent).toContain("Appearance");
  const refresh = host.querySelector('button[aria-label="Refresh settings"]') as HTMLButtonElement;
  await act(async () => { refresh.click(); });
  await settle(10);
  expect(failure(host).textContent).toContain("Couldn't refresh settings. Showing the last loaded ones.");
  expect(failure(host).querySelector("p")!.textContent).toBe("config unreadable");
  expect(host.textContent).toContain("Appearance");
});

test("skills that fail to load are the inline error; Retry reads them again", async () => {
  let reads = 0;
  mockFetch(() => {
    reads += 1;
    return reads === 1 ? jsonResponse({ error: "registry unreadable" }, 500) : jsonResponse({ skills: [] });
  });
  // In the app it sits inside the router: its line links to the Memory page.
  const { host } = await mountAsync(<MemoryRouter><SkillsPane /></MemoryRouter>);
  await settle(10);
  expect(failure(host).textContent).toContain("Couldn't load skills.");
  expect(redCard(host)).toBe(false);
  await act(async () => { retryIn(failure(host)).click(); });
  await settle(10);
  expect(reads).toBe(2);
  expect(has(host, '[data-slot="inline-error"]')).toBe(false);
  expect(host.textContent).toContain("No skills loaded.");
});

// A skill's source badge is a word, not the registry's identifier
// ("builtin").
test("a skill's source badge reads as a word", async () => {
  mockFetch(() => jsonResponse({ skills: [
    { name: "canvas-artifact", description: "How to design a report.", scope: ["manager"], source: "builtin", sourcePath: "/x" },
    { name: "mine", description: "Mine.", scope: ["worker"], source: "user", sourcePath: "/y" },
    { name: "theirs", description: "Theirs.", scope: ["worker"], source: "extra", sourcePath: "/z" }
  ] }));
  // In the app it sits inside the router: its line links to the Memory page.
  const { host } = await mountAsync(<MemoryRouter><SkillsPane /></MemoryRouter>);
  await settle();
  const badges = [...host.querySelectorAll("[data-slot=skill-source]")].map((b) => b.textContent);
  expect(badges).toEqual(["Built-in", "User", "Extra"]);
});

test("SkillsPane adds and saves extra skill directories and triggers a skills rescan", async () => {
  const posts: unknown[] = [];
  let refreshes = 0;
  let currentCfg = { ...CONFIG, skills: { extraDirs: ["/srv/existing"] } };
  mockFetch((call) => {
    const url = call.url;
    if (url.endsWith("/api/settings/config") && call.init?.method === "POST") {
      const body = JSON.parse(String(call.init.body)) as { skills?: { extraDirs: string[] } };
      posts.push(body);
      if (body.skills) currentCfg = { ...currentCfg, skills: { extraDirs: body.skills.extraDirs } };
      return jsonResponse(currentCfg);
    }
    if (url.endsWith("/api/settings/config")) return jsonResponse(currentCfg);
    if (url.endsWith("/api/skills/refresh")) {
      refreshes += 1;
      return jsonResponse({ skills: [] });
    }
    if (url.endsWith("/api/skills")) return jsonResponse({ skills: [] });
    throw new Error(`unexpected fetch: ${url}`);
  });

  const { host } = await mountAsync(
    <MemoryRouter>
      <SettingsConfigProvider>
        <SkillsPane />
      </SettingsConfigProvider>
    </MemoryRouter>
  );
  await settle(10);
  expect(host.textContent).toContain("/srv/existing");

  const input = host.querySelector<HTMLInputElement>('input[aria-label="Extra skill directory"]')!;
  const addBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Add"))!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "~/team-skills");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => { addBtn.click(); });
  expect(host.textContent).toContain("~/team-skills");

  const section = input.closest('[data-slot="settings-section"]')!;
  const saveBtn = [...section.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => { saveBtn.click(); });
  await settle(10);

  expect(posts).toEqual([{ skills: { extraDirs: ["/srv/existing", "~/team-skills"] } }]);
  expect(refreshes).toBe(1);
});
