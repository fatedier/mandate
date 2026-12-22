import { expect, test } from "bun:test";
import { act, useState } from "react";
import { api } from "@/lib/api-paths";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse, WebSearchKindSettings, WebSearchSettingsConfig } from "@shared/settings";
import { WebSearchPane } from "@/routes/settings/WebSearchPane";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settle, settleRounds, typeInto } from "../helpers/mount.js";

// The page knows no kind: it draws whatever the server lists, field by field.
const MODEL: WebSearchKindSettings = {
  id: "model", label: "Model search", description: "A model's built-in search, through its provider.", setUp: false,
  fields: [
    { key: "model", type: "model", label: "Model", description: "Only models on the Responses or Messages API can search.", required: true, value: "", options: [{ value: "p/m1", label: "p/m1 · Responses" }] },
    { key: "effort", type: "choice", label: "Reasoning effort", required: false, value: "low", options: [{ value: "low", label: "Low" }, { value: "high", label: "High" }] }
  ]
};
const TAVILY = (configured: boolean): WebSearchKindSettings => ({
  id: "tavily", label: "Tavily", description: "Tavily's search API.", setUp: configured,
  fields: [{ key: "apiKey", type: "secret", label: "API key", required: true, value: "", configured }]
});
const SEARXNG: WebSearchKindSettings = {
  id: "searxng", label: "SearXNG", description: "Your own instance. Its JSON output must be turned on.", setUp: false,
  fields: [{ key: "address", type: "url", label: "Address", required: true, value: "", placeholder: "https://search.example.com" }]
};
const PROBE: WebSearchKindSettings = {
  id: "probe", label: "Probe", description: "A test kind.", setUp: false,
  fields: [
    { key: "m", type: "model", label: "M", required: true, value: "", options: [{ value: "p/m1", label: "p/m1" }] },
    { key: "p", type: "provider", label: "P", required: false, value: "", options: [{ value: "openai-p", label: "openai-p" }] },
    { key: "s", type: "secret", label: "S", required: true, value: "", configured: false },
    { key: "u", type: "url", label: "U", required: false, value: "", placeholder: "https://u.example" },
    { key: "c", type: "choice", label: "C", required: false, value: "y", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] }
  ]
};

const configWith = (webSearch: WebSearchSettingsConfig) => ({ ok: true, restartRequired: false, models: { providers: {} }, webSearch }) as unknown as SettingsConfigResponse;

async function pane(start: WebSearchSettingsConfig, opts: {
  check?: (call: FetchCall) => Response;
  saved?: (body: { webSearch: WebSearchSettingsConfig }) => WebSearchSettingsConfig;
  /** A save is answered only once this settles. */
  hold?: Promise<void>;
} = {}) {
  let current = start;
  const saves: unknown[] = [];
  const checks: FetchCall[] = [];
  mockFetch((call) => {
    if (call.url === api.settingsWebSearchCheck) {
      checks.push(call);
      return opts.check ? opts.check(call) : jsonResponse({ ok: true, result: "works", count: 7, ms: 9_840, top: [] });
    }
    if (call.method === "POST") {
      const body = JSON.parse(String(call.init!.body));
      saves.push(body);
      current = opts.saved ? opts.saved(body) : current;
      if (opts.hold) return opts.hold.then(() => jsonResponse(configWith(current)));
    }
    return jsonResponse(configWith(current));
  });
  // The page mounts the pane again when Settings search opens and closes; the
  // provider, and any save it has on its way, stays.
  let remount = () => {};
  function Pane() {
    const [key, setKey] = useState(0);
    remount = () => setKey((k) => k + 1);
    return <WebSearchPane key={key} />;
  }
  const { host } = await mountAsync(<SettingsConfigProvider><Pane /></SettingsConfigProvider>);
  await settle();
  const rows = () => [...host.querySelectorAll('[data-slot="setting-row"] [data-slot="setting-label"]')].map((el) => el.textContent);
  const row = (label: string) => [...host.querySelectorAll<HTMLElement>('[data-slot="setting-row"]')].find((r) => r.querySelector('[data-slot="setting-label"]')?.textContent === label)!;
  const choose = async (rowLabel: string, optionLabel: string) => {
    const selectTrigger = row(rowLabel).querySelector<HTMLElement>('[data-slot="select-trigger"]');
    if (selectTrigger) {
      await act(async () => { selectTrigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await settle();
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === optionLabel)!;
      await act(async () => { option.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" })); option.click(); });
      await settle();
      return;
    }
    const searchTrigger = row(rowLabel).querySelector<HTMLButtonElement>(`button[aria-label="${rowLabel}"]`)!;
    await act(async () => { searchTrigger.click(); });
    await settle();
    const option = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find((o) => o.textContent === optionLabel)!;
    await act(async () => { option.click(); });
    await settle();
  };
  const type = async (rowLabel: string, value: string) => {
    const input = row(rowLabel).querySelector<HTMLInputElement>("input")!;
    await typeInto(input, value);
    await settle();
  };
  const press = async (label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;
    await act(async () => { button.click(); });
    await settleRounds();
  };
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label) ?? null;
  const chip = () => host.querySelector('[data-slot="section-header"]')?.textContent ?? "";
  const description = (rowLabel: string) => row(rowLabel).querySelector('[data-slot="setting-description"]')?.textContent ?? "";
  const again = async () => { await act(async () => { remount(); }); await settle(); };
  return { host, rows, row, choose, type, press, button, chip, description, saves, checks, again };
}

const KINDS = (tavilyConfigured = false) => [MODEL, TAVILY(tavilyConfigured), SEARXNG, PROBE];

test("saving sends the choice and the kind's values; a key only when typed, null when removed", async () => {
  const p = await pane({ use: "off", kinds: KINDS() });
  await p.choose("Search with", "Probe");
  await p.choose("M", "p/m1");
  await p.choose("P", "openai-p");
  await p.type("S", "new-secret");
  await p.type("U", "https://u.test");
  await p.choose("C", "X");
  await p.press("Save");
  expect(p.saves).toStrictEqual([{ webSearch: { use: "probe", kinds: { probe: { m: "p/m1", p: "openai-p", s: "new-secret", u: "https://u.test", c: "x" } } } }]);
  const q = await pane({ use: "tavily", kinds: KINDS(true) });
  await q.press("Remove");
  await q.press("Save");
  expect(q.saves).toStrictEqual([{ webSearch: { use: "tavily", kinds: { tavily: { apiKey: null } } } }]);
});

test("the check waits for a save, then says how many results and how long", async () => {
  const p = await pane({ use: "off", kinds: KINDS() }, { saved: (body) => ({ use: body.webSearch.use, kinds: KINDS(true) }) });
  await p.choose("Search with", "Tavily");
  expect([p.button("Save to check")?.disabled, p.checks.length]).toEqual([true, 0]);
  await p.type("API key", "tvly-key");
  await p.press("Save");
  expect(p.button("Check search")?.disabled).toBe(false);
  await p.press("Check search");
  expect(p.checks).toHaveLength(1);
  expect(p.row("Check").textContent).toContain("Search works: 7 results in 9.8 s");
  const failing = await pane({ use: "tavily", kinds: KINDS(true) }, { check: () => jsonResponse({ ok: true, result: "failed", message: "401 Unauthorized" }) });
  await failing.press("Check search");
  expect(failing.row("Check").textContent).toContain("Search failed: 401 Unauthorized");
});

test("model search field filters long model lists by typing and saves the selected model", async () => {
  const multiModel: WebSearchKindSettings = {
    ...MODEL,
    fields: [
      {
        ...MODEL.fields[0]!,
        options: [
          { value: "kilo/anthropic/claude-opus-5-5", label: "kilo/anthropic/claude-opus-5-5 · Messages" },
          { value: "cindy/deepseek/deepseek-flash", label: "cindy/deepseek/deepseek-flash · Responses" },
          { value: "cindy/google/gemini-4-neon", label: "cindy/google/gemini-4-neon · Messages" }
        ]
      },
      MODEL.fields[1]!
    ]
  };
  const p = await pane({ use: "model", kinds: [multiModel] });
  const trigger = p.row("Model").querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
  await act(async () => { trigger.click(); });
  await settle();
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
  expect(input !== null).toBe(true);
  await typeInto(input, "cindy neon");
  await settle();
  const items = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")];
  expect(items.map((el) => el.textContent)).toEqual(["cindy/google/gemini-4-neon · Messages"]);
  await act(async () => { items[0]!.click(); });
  await settle();
  expect(trigger.textContent).toBe("cindy/google/gemini-4-neon · Messages");
  await p.press("Save");
  expect(p.saves).toStrictEqual([{ webSearch: { use: "model", kinds: { model: { model: "cindy/google/gemini-4-neon" } } } }]);
});
