import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { ModelChoiceDto, ThreadModelDto } from "../../src/shared/api-contracts.js";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl.js";
import { useThreadModelsStore } from "../../src/client/store/thread-models.js";
import { useWakeModelStore } from "../../src/client/store/wake-models.js";
import { mount, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";

// The effort and tier the thread runs its model at: beside each model's row
// in the menu (a flyout, effort and tier side by side), under the selected
// row on a phone, and after the model's name on the composer's button.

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
  useThreadModelsStore.setState({ byThread: new Map(), revision: new Map(), latest: new Map(), applied: new Map(), writes: new Map() });
  useWakeModelStore.setState({ byWake: new Map(), told: 0, toldAt: new Map(), reads: 0, readAt: new Map() });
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
const button = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="thread-model"]');
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-content"] [role="menuitemradio"][aria-haspopup="menu"]')];
const rowOf = (name: string) => rows().find((r) => r.textContent?.startsWith(name))!;
const flyout = () => document.querySelector<HTMLElement>('[data-slot="thread-model-settings-menu"]');

async function openMenu(host: HTMLElement) {
  act(() => { button(host)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
  await settleUntil(() => rows().length > 0, "the menu opens");
}
/** The right arrow on a row opens its flyout, as a hover does. */
async function openFlyout(name: string) {
  const row = rowOf(name);
  act(() => { row.focus(); row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  await settleUntil(() => flyout() !== null, `the flyout of ${name} opens`);
}
const columns = () => [...flyout()!.children].map((column) => [...column.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-label"], [role="menuitemradio"]')]
  .map((el) => `${el.getAttribute("aria-checked") === "true" ? "✓" : ""}${el.textContent}`));
const pickInFlyout = (text: string) => act(() => { [...flyout()!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === text)!.click(); });

test("each model's flyout lists the effort, and beside it the tier when its API has one, each Default naming the route's", async () => {
  serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  await openMenu(m.host);
  await openFlyout("gpt-6.2-sol");
  expect(columns()).toEqual([
    ["Reasoning effort", "✓DefaultRoute: High", "None", "Minimal", "Low", "Medium", "High", "XHigh", "Max"],
    ["Service tier", "✓DefaultRoute: Ultrafast", "Fast", "Flex", "Ultrafast"]
  ]);
  act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settleUntil(() => rows().length === 0, "Escape closes the menu");
  // A Messages model has no tier: the effort alone.
  await openMenu(m.host);
  await openFlyout("Default");
  expect(columns()).toEqual([["Reasoning effort", "✓DefaultRoute: High", "None", "Minimal", "Low", "Medium", "High", "XHigh", "Max"]]);
});

test("a choice in another model's flyout picks it with that setting, and the menu stays open for the other", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  await openMenu(m.host);
  await openFlyout("gpt-6.1-sol");
  pickInFlyout("XHigh");
  await settleUntil(() => puts(calls).length === 1, "the choice is sent");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.1-sol", reasoningEffort: "xhigh" }]);
  await settleUntil(() => rowOf("gpt-6.1-sol")?.getAttribute("aria-checked") === "true", "the model is picked");
  expect(rows().length).toBeGreaterThan(0);
  // Its own flyout now: the tier goes, naming the model it is for.
  await openFlyout("gpt-6.1-sol");
  pickInFlyout("Flex");
  await settleUntil(() => puts(calls).length === 2, "the tier is sent");
  expect(puts(calls)[1]).toStrictEqual({ model: "codex/gpt-6.1-sol", serviceTier: "flex" });
  await settleUntil(() => button(m.host)!.textContent?.includes("XHigh · Flex") === true, "the button says the thread's own settings");
  // Default puts the route's back.
  pickInFlyout("DefaultRoute: High");
  await settleUntil(() => puts(calls).length === 3, "Default is sent");
  expect(puts(calls)[2]).toStrictEqual({ model: "codex/gpt-6.1-sol", reasoningEffort: null });
});

test("a press on a row picks only the model; the menu stays open, and the row says what it runs at", async () => {
  const calls = serve({ ...STATE, reasoningEffort: "max" });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  await openMenu(m.host);
  act(() => { rowOf("gpt-6.1-sol").click(); });
  await settleUntil(() => puts(calls).length === 1, "the pick is sent");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.1-sol" }]);
  await settleUntil(() => rowOf("gpt-6.1-sol")?.getAttribute("aria-checked") === "true", "the model is picked");
  expect(rowOf("gpt-6.1-sol").querySelector('[data-slot="thread-model-runs-at"]')?.textContent).toBe("Max");
  // A second press on the picked row sends nothing.
  act(() => { rowOf("gpt-6.1-sol").click(); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(puts(calls).length).toBe(1);
});

test("on a phone the selected row's button opens its effort and tier under it; a choice there is sent for that model", async () => {
  onCleanup(fakePhoneWidth());
  const calls = serve({ ...STATE, override: PLAN, routeServiceTier: "ultrafast", serviceTiers: PLAN.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  act(() => { button(m.host)!.click(); });
  await settleUntil(() => document.querySelector('[data-slot="thread-model-settings-panel"]') !== null, "the sheet opens with the panel");
  const toggle = document.querySelector<HTMLElement>('[data-slot="thread-model-settings-toggle"]')!;
  expect(toggle.textContent).toBe("High · Ultrafast");
  const panel = document.querySelector<HTMLElement>('[data-slot="thread-model-settings-panel"]')!;
  const groups = [...panel.querySelectorAll<HTMLElement>("[aria-label]")].map((g) => g.getAttribute("aria-label"));
  expect(groups).toEqual(["Reasoning effort", "Service tier"]);
  act(() => { [...panel.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Flex")!.click(); });
  await settleUntil(() => puts(calls).length === 1, "the tier is sent");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.2-sol", serviceTier: "flex" }]);
  act(() => { toggle.click(); });
  await settleUntil(() => document.querySelector('[data-slot="thread-model-settings-panel"]') === null, "the panel folds away");
});

test("each flyout names its own model's Default and marks only a tier that model has; a badged selected row leaves its settings to the button", async () => {
  const proxyPlan = choice("proxy", "openai/gpt-6.2-sol", { serviceTiers: ["priority"], routeReasoningEffort: "low" });
  serve({
    ...STATE,
    override: PLAN,
    choices: [{ providerName: "proxy", models: [CLAUDE, proxyPlan] }, { providerName: "codex", models: [PLAN, PLAN_OLD] }],
    reasoningEffort: "max",
    serviceTier: "flex",
    serviceTiers: PLAN.serviceTiers
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  expect(button(m.host)!.textContent).toContain("Max · Flex");
  await openMenu(m.host);
  // Two providers offer gpt-6.2-sol: the selected row carries a badge, and no settings.
  const picked = rows().find((r) => r.getAttribute("aria-checked") === "true")!;
  expect([picked.querySelector('[data-slot="model-provider-badge"]')?.textContent, picked.querySelector('[data-slot="thread-model-runs-at"]') === null]).toEqual(["codex", true]);
  await openFlyout("openai/gpt-6.2-sol");
  expect(columns()).toEqual([
    ["Reasoning effort", "DefaultRoute: Low", "None", "Minimal", "Low", "Medium", "High", "XHigh", "✓Max"],
    // It has no Flex: Default is what it would run at.
    ["Service tier", "✓DefaultRoute: none", "Fast"]
  ]);
});

test("a press on the row still shown as picked counts while another pick is on its way", async () => {
  let state = STATE;
  const held: Array<() => void> = [];
  const calls = mockFetch((call) => {
    if (call.method !== "PUT") return jsonResponse({ model: state });
    const body = JSON.parse(String(call.init?.body)) as { model?: string | null };
    // The first pick's answer waits until the test lets it go.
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
  await settleUntil(() => button(m.host) !== null, "the model is read");
  await openMenu(m.host);
  act(() => { rowOf("gpt-6.1-sol").click(); });
  await settleUntil(() => puts(calls).length === 1, "the pick is sent");
  // Default is still the one checked: its answer has not come.
  act(() => { rowOf("Default").click(); });
  act(() => { held.shift()!(); });
  await settleUntil(() => puts(calls).length === 2, "Default is sent after it");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.1-sol" }, { model: null }]);
  await settleUntil(() => rowOf("Default")?.getAttribute("aria-checked") === "true", "Default is picked again");
});

test("while a turn runs on a fallback, the button names it without the settings of the model the thread runs first", async () => {
  serve({ ...STATE, override: PLAN, reasoningEffort: "max", serviceTier: "flex", serviceTiers: PLAN.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId="wake_1" />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  act(() => useWakeModelStore.getState().set("wake_1", CLAUDE));
  await settleUntil(() => button(m.host)!.textContent?.startsWith("anthropic/claude-opus-5-5") === true, "the fallback is named");
  expect(m.host.querySelector('[data-slot="thread-model-settings"]') === null).toBe(true);
  act(() => useWakeModelStore.getState().set("wake_1", PLAN));
  await settleUntil(() => button(m.host)!.textContent?.includes("Max · Flex") === true, "back on its own model, with its settings");
});

test("on a phone the settings fold away under the row, and open again the next time the sheet does", async () => {
  onCleanup(fakePhoneWidth());
  serve({ ...STATE, override: PLAN, serviceTiers: PLAN.serviceTiers });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  const panel = () => document.querySelector('[data-slot="thread-model-settings-panel"]');
  act(() => { button(m.host)!.focus(); button(m.host)!.click(); });
  await settleUntil(() => panel() !== null, "the sheet opens with the panel");
  const toggle = document.querySelector<HTMLElement>('[data-slot="thread-model-settings-toggle"]')!;
  act(() => { toggle.focus(); toggle.click(); });
  await settleUntil(() => panel() === null, "the panel folds away");
  act(() => { toggle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settleUntil(() => document.activeElement === button(m.host), "the sheet closes, giving focus back");
  act(() => { button(m.host)!.click(); });
  await settleUntil(() => panel() !== null, "the panel is open again");
});

test("a setting chosen while its model's pick is on its way names that model, so a pick that fails leaves the other model as it was", async () => {
  let state = STATE;
  let release: (() => void) | null = null;
  const calls = mockFetch((call) => {
    if (call.method !== "PUT") return jsonResponse({ model: state });
    // The pick fails once its answer is let go; the setting after it is taken.
    if (release === null) return new Promise<Response>((resolve) => { release = () => resolve(jsonResponse({ error: "unavailable" }, 503)); });
    const body = JSON.parse(String(call.init?.body)) as { model?: string | null; reasoningEffort?: string | null };
    const all = state.choices.flatMap((g) => g.models);
    state = { ...state, override: body.model ? all.find((m) => m.ref === body.model)! : null, reasoningEffort: (body.reasoningEffort ?? null) as ThreadModelDto["reasoningEffort"] };
    return jsonResponse({ model: state });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  await openMenu(m.host);
  act(() => { rowOf("gpt-6.1-sol").click(); });
  await settleUntil(() => release !== null, "the pick is on its way");
  await openFlyout("gpt-6.1-sol");
  pickInFlyout("XHigh");
  act(() => { release!(); });
  await settleUntil(() => puts(calls).length === 2, "the setting is sent after it");
  expect(puts(calls)).toStrictEqual([{ model: "codex/gpt-6.1-sol" }, { model: "codex/gpt-6.1-sol", reasoningEffort: "xhigh" }]);
});

test("typing a name with a space in the menu looks for it and picks nothing; a Space on its own picks", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  await openMenu(m.host);
  const key = (el: HTMLElement, k: string) => act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
  const row = rowOf("gpt-6.1-sol");
  act(() => { row.focus(); });
  key(row, "g");
  key(row, " ");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(puts(calls).length).toBe(0);
  // Once the typing has lapsed, Space is a press.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  key(document.activeElement as HTMLElement, " ");
  await settleUntil(() => puts(calls).length === 1, "Space picks");
});

test("on a phone the row picked keeps its focus, so the arrows go on moving among the choices", async () => {
  onCleanup(fakePhoneWidth());
  serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => button(m.host) !== null, "the model is read");
  act(() => { button(m.host)!.focus(); button(m.host)!.click(); });
  const sheetRow = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((r) => r.textContent?.includes(name))!;
  await settleUntil(() => sheetRow("gpt-6.1-sol") !== undefined, "the sheet opens");
  const row = sheetRow("gpt-6.1-sol");
  act(() => { row.focus(); row.click(); });
  await settleUntil(() => row.getAttribute("aria-checked") === "true", "the pick is taken");
  expect([row.isConnected, document.activeElement === row]).toEqual([true, true]);
});
