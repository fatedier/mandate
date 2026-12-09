import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { ModelChoiceDto, ThreadModelDto } from "../../src/shared/api-contracts.js";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl.js";
import { resetPinnedModels } from "../../src/client/routes/window/chat/pinned-models.js";
import { useThreadModelsStore } from "../../src/client/store/thread-models.js";
import { useWakeRuntimeStore } from "../../src/client/store/wake-runtime.js";
import { mount, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";

// The effort and service tier the thread runs its model at: decoupled into
// an independent toolbar trigger on desktop (and a docked panel inside the
// mobile bottom sheet or narrow desktop popover when hidden from the bar).

const choice = (providerName: string, model: string, runs: Partial<ModelChoiceDto> = {}): ModelChoiceDto => ({
  ref: `${providerName}/${model}`, providerName, model, routeReasoningEffort: "high", routeServiceTier: "", serviceTiers: [], ...runs
});
const CLAUDE = choice("proxy", "anthropic/claude-opus-5-5");
const PLAN = choice("codex", "gpt-6.2-sol", { serviceTiers: ["priority", "flex", "ultrafast"], routeServiceTier: "ultrafast" });
const PLAN_OLD = choice("codex", "gpt-6.1-sol", { serviceTiers: ["priority", "flex", "ultrafast"] });
const STATE: ThreadModelDto = {
  default: CLAUDE,
  override: null,
  choices: [{ providerName: "proxy", models: [CLAUDE] }, { providerName: "codex", models: [PLAN, PLAN_OLD] }],
  reasoningEffort: null,
  serviceTier: null,
  routeReasoningEffort: "high",
  routeServiceTier: "",
  serviceTiers: []
};

afterEach(() => {
  runCleanups();
  resetPinnedModels();
  useThreadModelsStore.setState({ byThread: new Map(), revision: new Map(), latest: new Map(), applied: new Map(), writes: new Map() });
  useWakeRuntimeStore.getState().reset();
});

/** The server's model route: a PUT changes what it names, as the server does. */
function serve(initial: ThreadModelDto = STATE) {
  let state = initial;
  const calls = mockFetch((call) => {
    if (call.method === "PUT") {
      const body = JSON.parse(String(call.init?.body)) as { model?: string | null; reasoningEffort?: string | null; serviceTier?: string | null };
      const all = state.choices.flatMap((g) => g.models);
      if (body.model !== undefined) {
        const first = body.model === null ? state.default : all.find((m) => m.ref === body.model)!;
        state = { ...state, override: body.model === null ? null : first, routeReasoningEffort: first.routeReasoningEffort, routeServiceTier: first.routeServiceTier, serviceTiers: first.serviceTiers };
        if (state.serviceTier && !first.serviceTiers.includes(state.serviceTier)) state = { ...state, serviceTier: null };
      }
      if (body.reasoningEffort !== undefined) state = { ...state, reasoningEffort: body.reasoningEffort as ThreadModelDto["reasoningEffort"] };
      if (body.serviceTier !== undefined) state = { ...state, serviceTier: body.serviceTier as ThreadModelDto["serviceTier"] };
    }
    return jsonResponse({ model: state });
  });
  return calls;
}

const puts = (calls: FetchCall[]) => calls.filter((c) => c.method === "PUT").map((c) => JSON.parse(String(c.init?.body)) as unknown);
const modelButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="thread-model"]');
const effortButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="thread-model-effort"]');
const settingsPanel = () => document.querySelector<HTMLElement>('[data-slot="thread-model-settings-panel"]');
const pickerChoices = () => [...document.querySelectorAll<HTMLElement>('[data-slot="model-picker-surface"] [role="menuitemradio"]')];
const providerTabs = () => [...document.querySelectorAll<HTMLButtonElement>('[data-slot="model-provider-tab"]')];

async function openModelPicker(host: HTMLElement) {
  act(() => { modelButton(host)!.click(); });
  await settleUntil(() => pickerChoices().length > 0, "the model picker opens");
}

async function openEffortPicker(host: HTMLElement) {
  act(() => { effortButton(host)!.click(); });
  await settleUntil(() => settingsPanel() !== null, "the effort picker opens");
}

function clickPanelOption(groupLabel: string, text: string) {
  const group = settingsPanel()!.querySelector<HTMLElement>(`[aria-label="${groupLabel}"]`)!;
  const btn = [...group.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);
  if (!btn) throw new Error(`option ${text} not found in ${groupLabel}`);
  act(() => { btn.click(); });
}

test("the independent effort popover lists reasoning effort, plus service tier when the active model supports tiers", async () => {
  serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => effortButton(m.host) !== null, "the controls are read");
  expect(effortButton(m.host)!.textContent).toBe("High");

  // Messages model has no tier: only Reasoning effort group.
  await openEffortPicker(m.host);
  expect([...settingsPanel()!.querySelectorAll<HTMLElement>("[aria-label]")].map((g) => g.getAttribute("aria-label"))).toEqual(["Reasoning effort"]);
  expect(settingsPanel()!.textContent).toContain("Route: High");

  // Switch to a model with tiers: Effort button shows High · Ultrafast and popover adds Service tier.
  await openModelPicker(m.host);
  act(() => { providerTabs().find((t) => t.textContent?.includes("codex"))!.click(); });
  act(() => { pickerChoices().find((r) => r.textContent?.includes("gpt-6.2-sol"))!.click(); });
  await settleUntil(() => effortButton(m.host)!.textContent === "High · Ultrafast", "tier updates on effort trigger");

  await openEffortPicker(m.host);
  expect([...settingsPanel()!.querySelectorAll<HTMLElement>("[aria-label]")].map((g) => g.getAttribute("aria-label"))).toEqual(["Reasoning effort", "Service tier"]);
  expect(settingsPanel()!.textContent).toContain("Route: Ultrafast");
});

test("changing effort and tier from the independent popover sends PUTs and updates the trigger", async () => {
  const calls = serve({ ...STATE, override: PLAN_OLD, serviceTiers: PLAN_OLD.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => effortButton(m.host) !== null, "the controls are read");

  await openEffortPicker(m.host);
  clickPanelOption("Reasoning effort", "XHigh");
  await settleUntil(() => puts(calls).length === 1, "effort is sent");
  expect(puts(calls)[0]).toStrictEqual({ model: "codex/gpt-6.1-sol", reasoningEffort: "xhigh" });

  clickPanelOption("Service tier", "Flex");
  await settleUntil(() => puts(calls).length === 2, "tier is sent");
  expect(puts(calls)[1]).toStrictEqual({ model: "codex/gpt-6.1-sol", serviceTier: "flex" });
  await settleUntil(() => effortButton(m.host)!.textContent === "XHigh · Flex", "trigger reflects both settings");

  // Setting Default returns effort to the route's default.
  clickPanelOption("Reasoning effort", "Default");
  await settleUntil(() => puts(calls).length === 3, "Default effort is sent");
  expect(puts(calls)[2]).toStrictEqual({ model: "codex/gpt-6.1-sol", reasoningEffort: null });
});

test("clicking an already-picked model sends no duplicate PUT", async () => {
  const calls = serve({ ...STATE, override: PLAN_OLD, reasoningEffort: "max", serviceTiers: PLAN_OLD.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => modelButton(m.host) !== null, "the model is read");
  await openModelPicker(m.host);
  const pickedRow = pickerChoices().find((r) => r.getAttribute("aria-checked") === "true")!;
  expect(pickedRow.textContent).toContain("gpt-6.1-sol");
  act(() => { pickedRow.click(); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(puts(calls).length).toBe(0);
});

test("a press on Default while another pick is in flight queues Default after it", async () => {
  let state = STATE;
  const held: Array<() => void> = [];
  const calls = mockFetch((call) => {
    if (call.method !== "PUT") return jsonResponse({ model: state });
    const body = JSON.parse(String(call.init?.body)) as { model?: string | null };
    return new Promise<Response>((resolve) => {
      const answer = () => {
        const all = state.choices.flatMap((g) => g.models);
        state = { ...state, override: body.model ? all.find((m) => m.ref === body.model)! : null };
        resolve(jsonResponse({ model: state }));
      };
      if (held.length === 0 && body.model) held.push(answer); else answer();
    });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => modelButton(m.host) !== null, "the model is read");

  await openModelPicker(m.host);
  act(() => { providerTabs().find((t) => t.textContent?.includes("codex"))!.click(); });
  act(() => { pickerChoices().find((r) => r.textContent?.includes("gpt-6.1-sol"))!.click(); });
  await settleUntil(() => puts(calls).length === 1, "the pick is sent");

  // Open again before the first pick resolves; Default is still shown checked, clicking it still queues null.
  await openModelPicker(m.host);
  act(() => { pickerChoices()[0]!.click(); });
  act(() => { held.shift()!(); });
  await settleUntil(() => puts(calls).length === 2, "Default is sent after it");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.1-sol" }, { model: null }]);
});

test("while a turn runs on a fallback, the effort trigger hides and closes any open effort popover without reopening afterward", async () => {
  serve({ ...STATE, override: PLAN, reasoningEffort: "max", serviceTier: "flex", serviceTiers: PLAN.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId="wake_1" />);
  onCleanup(m.unmount);
  await settleUntil(() => modelButton(m.host) !== null, "the model is read");
  expect(effortButton(m.host)?.textContent).toBe("Max · Flex");

  await openEffortPicker(m.host);
  expect(settingsPanel()).not.toBeNull();

  act(() => useWakeRuntimeStore.getState().setModel("wake_1", CLAUDE));
  await settleUntil(() => modelButton(m.host)!.textContent?.startsWith("anthropic/claude-opus-5-5") === true, "the fallback is named");
  expect(effortButton(m.host)).toBeNull();
  expect(settingsPanel()).toBeNull();

  act(() => useWakeRuntimeStore.getState().setModel("wake_1", PLAN));
  await settleUntil(() => effortButton(m.host)?.textContent === "Max · Flex", "back on its own model, with its settings");
  expect(settingsPanel()).toBeNull();
});

test("a setting chosen while its model's pick is on its way names that model, so a failed pick leaves the other model as it was", async () => {
  let state = STATE;
  let release: (() => void) | null = null;
  const calls = mockFetch((call) => {
    if (call.method !== "PUT") return jsonResponse({ model: state });
    if (release === null) return new Promise<Response>((resolve) => { release = () => resolve(jsonResponse({ error: "unavailable" }, 503)); });
    const body = JSON.parse(String(call.init?.body)) as { model?: string | null; reasoningEffort?: string | null };
    const all = state.choices.flatMap((g) => g.models);
    state = { ...state, override: body.model ? all.find((m) => m.ref === body.model)! : null, reasoningEffort: (body.reasoningEffort ?? null) as ThreadModelDto["reasoningEffort"] };
    return jsonResponse({ model: state });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => modelButton(m.host) !== null, "the model is read");

  await openModelPicker(m.host);
  act(() => { providerTabs().find((t) => t.textContent?.includes("codex"))!.click(); });
  act(() => { pickerChoices().find((r) => r.textContent?.includes("gpt-6.1-sol"))!.click(); });
  await settleUntil(() => release !== null, "the pick is on its way");

  await openEffortPicker(m.host);
  clickPanelOption("Reasoning effort", "XHigh");
  act(() => { release!(); });
  await settleUntil(() => puts(calls).length === 2, "the setting is sent after it");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.1-sol" }, { model: "codex/gpt-6.1-sol", reasoningEffort: "xhigh" }]);
});

test("on a phone the model sheet docks effort and service tier at the bottom, and Close returns focus to the trigger", async () => {
  onCleanup(fakePhoneWidth());
  const calls = serve({ ...STATE, override: PLAN, routeServiceTier: "ultrafast", serviceTiers: PLAN.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => modelButton(m.host) !== null, "the model is read");

  await openModelPicker(m.host);
  await settleUntil(() => settingsPanel() !== null, "the sheet opens with the docked settings panel");
  const closeBtn = document.querySelector<HTMLButtonElement>('[data-slot="thread-model-sheet"] button[aria-label="Close"]');
  expect(closeBtn).not.toBeNull();
  const groups = [...settingsPanel()!.querySelectorAll<HTMLElement>("[aria-label]")].map((g) => g.getAttribute("aria-label"));
  expect(groups).toEqual(["Reasoning effort", "Service tier"]);

  clickPanelOption("Service tier", "Flex");
  await settleUntil(() => puts(calls).length === 1, "the tier is sent");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.2-sol", serviceTier: "flex" }]);

  act(() => { closeBtn!.click(); });
  await settleUntil(
    () => document.querySelector('[data-slot="thread-model-sheet"]')?.getAttribute("data-state") !== "open",
    "Close dismisses the phone model sheet"
  );
  expect(document.activeElement === modelButton(m.host)).toBe(true);
});

test("on a phone the row picked keeps its focus, so the arrows go on moving among the choices", async () => {
  onCleanup(fakePhoneWidth());
  serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => modelButton(m.host) !== null, "the model is read");
  act(() => { modelButton(m.host)!.focus(); modelButton(m.host)!.click(); });
  await settleUntil(() => pickerChoices().length > 0, "the sheet opens");
  act(() => { providerTabs().find((t) => t.textContent?.includes("codex"))!.click(); });
  const row = pickerChoices().find((r) => r.textContent?.includes("gpt-6.1-sol"))!;
  act(() => { row.focus(); row.click(); });
  await settleUntil(() => row.getAttribute("aria-checked") === "true", "the pick is taken");
  expect([row.isConnected, document.activeElement === row]).toEqual([true, true]);
});
