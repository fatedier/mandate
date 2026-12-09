import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { ThreadModelDto } from "../../src/shared/api-contracts.js";
import { SSE_EVENTS } from "../../src/shared/api-contracts.js";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl.js";
import { resetPinnedModels } from "../../src/client/routes/window/chat/pinned-models.js";
import { choiceName, defaultChoiceNote, defaultChoiceParts, modelLabel, pausedNote, selectToolbarFitLevel, sharedModelShortNames } from "../../src/client/routes/window/chat/thread-model.js";
import { useThreadModelsStore } from "../../src/client/store/thread-models.js";
import { useWakeRuntimeStore } from "../../src/client/store/wake-runtime.js";
import { attachSnapshotSseListeners } from "../../src/client/lib/snapshot-sse-listeners.js";
import { fetchThreadById } from "../../src/client/store/agent-chat-api.js";
import { mount, settleRounds, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";

// The composer's model: what the thread's turn calls now, else its pick,
// else its Default; a dual-column popover (a bottom sheet on a phone) switches it.

/** A model as the thread's choices name it: Default runs it at High, with no tier. */
const ref = (providerName: string, model: string) => ({ ref: `${providerName}/${model}`, providerName, model, routeReasoningEffort: "high" as const, routeServiceTier: "" as const, serviceTiers: [] });
/** Neither effort nor tier set on the thread. */
const DEFAULT_SETTINGS = { reasoningEffort: null, serviceTier: null, routeReasoningEffort: "high", routeServiceTier: "", serviceTiers: [] } satisfies Partial<ThreadModelDto>;
const STATE: ThreadModelDto = {
  ...DEFAULT_SETTINGS,
  default: ref("provider-1", "anthropic/claude-opus-5-5"),
  override: null,
  choices: [
    { providerName: "provider-1", models: [ref("provider-1", "anthropic/claude-opus-5-5"), ref("provider-1", "openai/gpt-6.1-sol")] },
    { providerName: "kilo", models: [ref("kilo", "anthropic/claude-opus-5.5"), ref("kilo", "acme/swift-2")] }
  ]
};

afterEach(() => {
  runCleanups();
  resetPinnedModels();
  useThreadModelsStore.setState({ byThread: new Map(), revision: new Map(), latest: new Map(), applied: new Map(), writes: new Map() });
  useWakeRuntimeStore.getState().reset();
});

/** The server's model route: GET answers the state, PUT the state with its pick. */
function serve(initial: ThreadModelDto = STATE) {
  let state = initial;
  const calls = mockFetch((call) => {
    if (call.method === "PUT") {
      const picked = (JSON.parse(String(call.init?.body)) as { model: string | null }).model;
      const all = state.choices.flatMap((g) => g.models);
      state = { ...state, override: picked === null ? null : all.find((m) => m.ref === picked) ?? null };
    }
    return jsonResponse({ model: state });
  });
  return calls;
}

const nameShown = (host: HTMLElement) => host.querySelector('[data-slot="thread-model-name"]')?.textContent ?? null;
const button = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="thread-model"]');
const pickerChoices = () => [...document.querySelectorAll<HTMLElement>('[data-slot="model-picker-surface"] [role="menuitemradio"]')];
const providerTabs = () => [...document.querySelectorAll<HTMLButtonElement>('[data-slot="model-provider-tab"]')];
const searchInput = () => document.querySelector<HTMLInputElement>('[data-slot="model-picker-search"]');

async function openPicker(host: HTMLElement, also: () => boolean = () => true, label = "the picker opens") {
  act(() => { button(host)!.click(); });
  await settleUntil(() => pickerChoices().length > 0 && also(), label);
}

function selectProviderTab(name: string) {
  const tab = providerTabs().find((t) => t.textContent?.includes(name));
  if (!tab) throw new Error(`provider tab not found: ${name}`);
  act(() => { tab.click(); });
}

function setSearch(value: string) {
  const input = searchInput()!;
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

function pressEscape() {
  act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
}

const puts = (calls: FetchCall[]) => calls.filter((c) => c.method === "PUT").map((c) => JSON.parse(String(c.init?.body)) as unknown);

test("the name keeps gateway prefixes intact, and appends its provider when not Default's or when another provider offers the same model", () => {
  expect(modelLabel(STATE, null)).toBe("anthropic/claude-opus-5-5");
  expect(modelLabel({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") }, null)).toBe("openai/gpt-6.1-sol");
  expect(modelLabel(STATE, ref("kilo", "anthropic/claude-opus-5.5"))).toBe("anthropic/claude-opus-5.5 · kilo");
  expect(modelLabel({ ...STATE, override: ref("kilo", "acme/swift-2") }, ref("provider-1", "anthropic/claude-opus-5-5"))).toBe("anthropic/claude-opus-5-5");
  const twins = [ref("p", "openai/gpt-x"), ref("p", "azure/gpt-x"), ref("p", "anthropic/claude-y")];
  expect(twins.map((m) => choiceName(m))).toEqual(["openai/gpt-x", "azure/gpt-x", "anthropic/claude-y"]);
  const sharedState: ThreadModelDto = {
    ...DEFAULT_SETTINGS,
    default: ref("provider-1", "openai/gpt-6.2-sol"),
    override: null,
    choices: [
      { providerName: "provider-1", models: [ref("provider-1", "openai/gpt-6.2-sol"), ref("provider-1", "deepseek/deepseek-flash")] },
      { providerName: "codex", models: [ref("codex", "gpt-6.2-sol")] }
    ]
  };
  expect([...sharedModelShortNames(sharedState)]).toEqual(["gpt-6.2-sol"]);
  expect(modelLabel(sharedState, null)).toBe("openai/gpt-6.2-sol · provider-1");
  expect(defaultChoiceNote(sharedState)).toBe("openai/gpt-6.2-sol · provider-1");
  expect(modelLabel({ ...sharedState, override: ref("provider-1", "deepseek/deepseek-flash") }, null)).toBe("deepseek/deepseek-flash");
  expect(modelLabel({ ...sharedState, override: ref("codex", "gpt-6.2-sol") }, null)).toBe("gpt-6.2-sol · codex");
});

test("selectToolbarFitLevel progressively sheds full quota -> effort -> provider -> L4 scroll as width shrinks", () => {
  const base = {
    namePx: 140,
    providerPx: 65,
    effortPx: 55,
    quotaFullPx: 110,
    quotaCompactPx: 46,
    hasProvider: true,
    hasEffort: true,
    hasQuota: true,
    isMobile: false
  };
  // Headless / pre-layout 0px defaults to L0.
  expect(selectToolbarFitLevel({ ...base, availablePx: 0 })).toBe(0);
  expect(selectToolbarFitLevel({ ...base, availablePx: 300, namePx: 0 })).toBe(0);
  // L0: 140 + 65 + (55+4) + (110+4) = 378
  expect(selectToolbarFitLevel({ ...base, availablePx: 380 })).toBe(0);
  // L1: compact quota -> 140 + 65 + (55+4) + (46+4) = 314
  expect(selectToolbarFitLevel({ ...base, availablePx: 320 })).toBe(1);
  // L2: hide effort -> 140 + 65 + (46+4) = 255
  expect(selectToolbarFitLevel({ ...base, availablePx: 260 })).toBe(2);
  // L3: hide provider -> 140 + (46+4) = 190
  expect(selectToolbarFitLevel({ ...base, availablePx: 200 })).toBe(3);
  // L4: model name + compact quota still exceeds available width -> horizontal scroll rail
  expect(selectToolbarFitLevel({ ...base, availablePx: 170 })).toBe(4);
});

test("the composer names the Default, then the running turn's model, then the pick once the turn is over", async () => {
  serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  expect([nameShown(m.host), button(m.host)?.getAttribute("aria-label")]).toEqual(["openai/gpt-6.1-sol", "Model for this thread: openai/gpt-6.1-sol"]);
  m.rerender(<ThreadModelControl threadId="thr_1" wakeId="wake_1" />);
  act(() => useWakeRuntimeStore.getState().setModel("wake_1", ref("kilo", "anthropic/claude-opus-5.5")));
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5.5 · kilo");
  act(() => useWakeRuntimeStore.getState().setModel("wake_2", ref("kilo", "acme/swift-2")));
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5.5 · kilo");
  m.rerender(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  expect(nameShown(m.host)).toBe("openai/gpt-6.1-sol");
});

test("the dual-column popover groups models by provider tab, supports search and pinning, and closes on pick", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  await openPicker(m.host);

  // Opens on the active model's provider ("provider-1") with Default strip above.
  expect(providerTabs().map((t) => t.textContent)).toEqual(["Pinned0", "Pprovider-12", "Kkilo2"]);
  expect(pickerChoices().map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([
    ["Defaultanthropic/claude-opus-5-5", "true"],
    ["anthropic/claude-opus-5-5", "false"],
    ["openai/gpt-6.1-sol", "false"]
  ]);
  // No redundant provider badges inside a single-provider pane.
  expect(document.querySelectorAll('[data-slot="model-provider-badge"]').length).toBe(0);

  // Switch provider tab to kilo and pin a model.
  selectProviderTab("kilo");
  expect(pickerChoices().map((i) => i.textContent)).toEqual([
    "Defaultanthropic/claude-opus-5-5",
    "anthropic/claude-opus-5.5",
    "acme/swift-2"
  ]);
  const pinButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="model-pin-button"]')];
  act(() => { pinButtons[0]!.click(); });
  selectProviderTab("Pinned");
  expect(pickerChoices().map((i) => i.textContent)).toEqual([
    "Defaultanthropic/claude-opus-5-5",
    "anthropic/claude-opus-5.5kilo"
  ]);
  expect([...document.querySelectorAll('[data-slot="model-provider-badge"]')].map((b) => b.textContent)).toEqual(["kilo"]);

  // Multi-token search spans all providers and shows provider badges.
  setSearch("kilo swift");
  expect(pickerChoices().map((i) => i.textContent)).toEqual(["acme/swift-2kilo"]);

  // Picking closes the desktop popover and writes the chosen ref.
  act(() => { pickerChoices()[0]!.click(); });
  await settleUntil(() => nameShown(m.host) === "acme/swift-2 · kilo", "the pick is named");
  await settleUntil(() => pickerChoices().length === 0, "the desktop popover closes on pick");
  expect(puts(calls)).toStrictEqual([{ model: "kilo/acme/swift-2" }]);
});

test("search ignores IME Enter/ArrowDown, clears query on first Escape, and navigates across Default and choices", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  await openPicker(m.host);

  // ArrowDown from empty search focuses Default, then ArrowDown/End/Home move among Default and models.
  const input = searchInput()!;
  act(() => { input.focus(); input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  expect(document.activeElement?.textContent).toBe("Defaultanthropic/claude-opus-5-5");
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  expect(document.activeElement?.textContent).toBe("anthropic/claude-opus-5-5");
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); });
  expect(document.activeElement?.textContent).toBe("openai/gpt-6.1-sol");
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })); });
  expect(document.activeElement?.textContent).toBe("Defaultanthropic/claude-opus-5-5");

  // During IME composition, Enter does not pick a matching model.
  setSearch("swift");
  act(() => {
    input.focus();
    input.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(puts(calls)).toStrictEqual([]);
  expect(pickerChoices().length).toBe(1);
  act(() => { input.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true })); });

  // First Escape clears the non-empty query while keeping the popover open; second Escape closes it.
  pressEscape();
  await settleUntil(() => searchInput()?.value === "", "first Escape clears search");
  expect(pickerChoices().length).toBe(3);
  pressEscape();
  await settleUntil(() => pickerChoices().length === 0, "second Escape closes popover");
});

test("pinned models stay available in memory when localStorage.setItem throws", async () => {
  serve();
  const origDesc = Object.getOwnPropertyDescriptor(localStorage, "setItem");
  const origFn = localStorage.setItem;
  Object.defineProperty(localStorage, "setItem", {
    configurable: true,
    writable: true,
    value: () => { throw new Error("QuotaExceededError"); }
  });
  onCleanup(() => {
    if (origDesc) Object.defineProperty(localStorage, "setItem", origDesc);
    else {
      delete (localStorage as unknown as Record<string, unknown>).setItem;
      if (localStorage.setItem !== origFn) localStorage.setItem = origFn;
    }
  });

  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  await openPicker(m.host);
  const pinBtn = document.querySelector<HTMLButtonElement>('[data-slot="model-pin-button"]')!;
  act(() => { pinBtn.click(); });
  selectProviderTab("Pinned");
  expect(pickerChoices().map((r) => r.textContent)).toEqual([
    "Defaultanthropic/claude-opus-5-5",
    "anthropic/claude-opus-5-5provider-1"
  ]);
});

test("duplicate short model names show provider in Default note and search results", async () => {
  const dupState: ThreadModelDto = {
    ...DEFAULT_SETTINGS,
    default: ref("provider-1", "openai/gpt-6.2-sol"),
    override: null,
    choices: [
      { providerName: "provider-1", models: [ref("provider-1", "openai/gpt-6.2-sol"), ref("provider-1", "deepseek/deepseek-flash")] },
      { providerName: "codex", models: [ref("codex", "gpt-6.2-sol")] }
    ]
  };
  serve(dupState);
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  expect(nameShown(m.host)).toBe("openai/gpt-6.2-sol · provider-1");
  await openPicker(m.host);
  expect(defaultChoiceParts(dupState)).toEqual({ name: "openai/gpt-6.2-sol", provider: "provider-1", paused: null });
  expect(pickerChoices()[0]!.querySelector('[data-slot="default-model-provider"]')?.textContent).toBe(" · provider-1");

  // Cross-provider search disambiguates duplicates with provider badges.
  setSearch("gpt-6.2-sol");
  expect([...document.querySelectorAll('[data-slot="model-provider-badge"]')].map((b) => b.textContent)).toEqual(["provider-1", "codex"]);
});

test("on a phone the sheet shows provider chips, Default note, search with badges, and Default sends null", async () => {
  onCleanup(fakePhoneWidth());
  const calls = serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  await openPicker(m.host);

  expect(providerTabs().map((t) => t.textContent)).toEqual(["Pinned0", "provider-1", "kilo"]);
  expect(pickerChoices().map((r) => [r.textContent, r.getAttribute("aria-checked")])).toEqual([
    ["Defaultanthropic/claude-opus-5-5", "false"],
    ["anthropic/claude-opus-5-5", "false"],
    ["openai/gpt-6.1-sol", "true"]
  ]);
  act(() => { pickerChoices()[0]!.click(); });
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "Default is named");
  expect(puts(calls)).toStrictEqual([{ model: null }]);
});

test("a change the server announces reads the thread's model again", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  const gets = () => calls.filter((c) => c.method === "GET" && c.url.endsWith("/api/agents/threads/thr_1/model")).length;
  expect(gets()).toBe(1);
  act(() => useThreadModelsStore.getState().changed("thr_1"));
  await settleUntil(() => gets() === 2, "read again");
  act(() => useThreadModelsStore.getState().changed("thr_other"));
  await settleRounds();
  expect(gets()).toBe(2);
});

test("the stream tells each wake's model, drops it when the wake ends and all of them on a reconnect, and asks a changed thread again", () => {
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  const send = (type: string, data: unknown) => source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  const model = ref("kilo", "anthropic/claude-opus-5.5");
  send(SSE_EVENTS.agentWakeModel, { threadId: "thr_1", wakeId: "wake_1", model });
  send(SSE_EVENTS.agentWakeModel, { threadId: "thr_2", wakeId: "wake_2", model });
  expect([...useWakeRuntimeStore.getState().modelByWake.keys()]).toEqual(["wake_1", "wake_2"]);
  send(SSE_EVENTS.agentWakeFinished, { threadId: "thr_1", wakeId: "wake_1", status: "finished" });
  expect([...useWakeRuntimeStore.getState().modelByWake.keys()]).toEqual(["wake_2"]);
  source.dispatchEvent(new Event("open"));
  expect(useWakeRuntimeStore.getState().modelByWake.size).toBe(0);
  send(SSE_EVENTS.agentThreadModelChanged, { threadId: "thr_1" });
  expect(useThreadModelsStore.getState().revision.get("thr_1")).toBe(1);
});

test("Default in the picker sends null, taking the thread back to its route's model", async () => {
  const calls = serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) === "openai/gpt-6.1-sol", "the pick is read");
  await openPicker(m.host);
  const first = pickerChoices()[0]!;
  expect([first.textContent, first.getAttribute("aria-checked")]).toEqual(["Defaultanthropic/claude-opus-5-5", "false"]);
  act(() => { first.click(); });
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "Default is named");
  expect(puts(calls)).toStrictEqual([{ model: null }]);
});

test("a read that answers after a choice was sent does not undo it", async () => {
  let state: ThreadModelDto = STATE;
  let release: (() => void) | null = null;
  let gets = 0;
  mockFetch(async (call) => {
    if (call.method === "PUT") {
      const picked = (JSON.parse(String(call.init?.body)) as { model: string | null }).model;
      state = { ...state, override: state.choices.flatMap((g) => g.models).find((m) => m.ref === picked) ?? null };
      return jsonResponse({ model: state });
    }
    gets += 1;
    const seen = state;
    if (gets === 2) await new Promise<void>((resolve) => { release = resolve; });
    return jsonResponse({ model: seen });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "the model is read");
  await openPicker(m.host, () => release !== null, "the picker opens, its read held");
  selectProviderTab("kilo");
  act(() => { pickerChoices()[1]!.click(); });
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5.5 · kilo", "the pick is named");
  await act(async () => { release!(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5.5 · kilo");
});

test("a thread read that answers after the stream named a newer model for its turn keeps the newer one", async () => {
  let release: (() => void) | null = null;
  const older = ref("provider-1", "anthropic/claude-opus-5-5");
  const newer = ref("kilo", "anthropic/claude-opus-5.5");
  mockFetch(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return jsonResponse({ thread: { id: "thr_1" }, messages: [], activeWake: { wakeId: "wake_9", startedAt: "2026-10-24T01:00:00.000Z", model: older } });
  });
  const read = fetchThreadById("thr_1");
  await settleUntil(() => release !== null, "the read is under way");
  useWakeRuntimeStore.getState().setModel("wake_9", newer);
  release!();
  await read;
  expect(useWakeRuntimeStore.getState().modelByWake.get("wake_9")).toEqual(newer);
});

test("a reconnect reads a shown thread's model again: a change while the stream was down is not lost", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  act(() => { source.dispatchEvent(new Event("open")); });
  await settleUntil(() => calls.filter((c) => c.method === "GET").length === 2, "read again after the reconnect");
});

test("on a phone, focus goes back to the model's name once the sheet closes", async () => {
  onCleanup(fakePhoneWidth());
  serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  act(() => { button(m.host)!.focus(); button(m.host)!.click(); });
  await settleUntil(() => pickerChoices().length > 0, "the sheet opens");
  act(() => { pickerChoices()[2]!.click(); });
  pressEscape();
  await settleUntil(() => document.activeElement === button(m.host), "focus is back on the name");
});

test("of two reads of a thread, the later begun wins whichever answers last", async () => {
  const releases: Array<() => void> = [];
  const older = ref("provider-1", "anthropic/claude-opus-5-5");
  const newer = ref("kilo", "anthropic/claude-opus-5.5");
  let n = 0;
  mockFetch(async () => {
    const model = n++ === 0 ? older : newer;
    await new Promise<void>((resolve) => { releases.push(resolve); });
    return jsonResponse({ thread: { id: "thr_1" }, messages: [], activeWake: { wakeId: "wake_9", startedAt: "2026-10-24T01:00:00.000Z", model } });
  });
  const first = fetchThreadById("thr_1");
  const second = fetchThreadById("thr_1");
  await settleUntil(() => releases.length === 2, "both reads are under way");
  releases[1]!();
  await second;
  releases[0]!();
  await first;
  expect(useWakeRuntimeStore.getState().modelByWake.get("wake_9")).toEqual(newer);
});

test("a control whose first read failed reads again on a reconnect, and shows", async () => {
  let fail = true;
  mockFetch(() => (fail ? new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } }) : jsonResponse({ model: STATE })));
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(button(m.host) === null).toBe(true);
  fail = false;
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  act(() => { source.dispatchEvent(new Event("open")); });
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "the name shows after the reconnect");
});

test("on a phone the sheet's choices are one stop: the arrows, Home and End move among them", async () => {
  onCleanup(fakePhoneWidth());
  serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  await openPicker(m.host);
  const rows = () => pickerChoices();
  expect(rows().map((r) => r.tabIndex)).toEqual([-1, -1, 0]);
  const focused = () => (document.activeElement as HTMLElement | null)?.textContent ?? null;
  const key = (k: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
  act(() => { rows()[2]!.focus(); });
  key("ArrowDown");
  expect(focused()).toBe("Defaultanthropic/claude-opus-5-5");
  key("End");
  expect(focused()).toBe("openai/gpt-6.1-sol");
  key("ArrowUp");
  expect(focused()).toBe("anthropic/claude-opus-5-5");
  key("Home");
  expect(focused()).toBe("Defaultanthropic/claude-opus-5-5");
});

test("a second pick waits for the first to be answered, so the server ends on the last one", async () => {
  let state: ThreadModelDto = STATE;
  const held: Array<() => void> = [];
  const order: string[] = [];
  const calls = mockFetch(async (call) => {
    if (call.method === "PUT") {
      const picked = (JSON.parse(String(call.init?.body)) as { model: string | null }).model;
      if (held.length === 0) await new Promise<void>((resolve) => { held.push(resolve); });
      order.push(String(picked));
      state = { ...state, override: state.choices.flatMap((g) => g.models).find((m) => m.ref === picked) ?? null };
    }
    return jsonResponse({ model: state });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");

  await openPicker(m.host);
  act(() => { pickerChoices()[2]!.click(); });
  await settleUntil(() => held.length === 1, "the first write is under way");
  await settleUntil(() => pickerChoices().length === 0, "first pick closes popover");

  await openPicker(m.host);
  selectProviderTab("kilo");
  act(() => { pickerChoices()[1]!.click(); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls.filter((c) => c.method === "PUT").length).toBe(1);
  held[0]!();
  await settleUntil(() => order.length === 2, "both writes reached the server");
  expect(order).toStrictEqual(["provider-1/openai/gpt-6.1-sol", "kilo/anthropic/claude-opus-5.5"]);
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5.5 · kilo", "the last pick is named");
});

test("a read's answer still counts when a read begun after it failed", async () => {
  let releaseFirst: (() => void) | null = null;
  let gets = 0;
  mockFetch(async () => {
    const nth = ++gets;
    if (nth === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    if (nth === 2) return new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } });
    return jsonResponse({ model: STATE });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => releaseFirst !== null, "the first read goes out");
  act(() => useThreadModelsStore.getState().changed("thr_1"));
  await settleUntil(() => gets === 2, "the announced change is read, and fails");
  await act(async () => { releaseFirst!(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5-5");
});

test("a read begun while a choice is on its way waits for it: the choice stays when a later read fails", async () => {
  let state: ThreadModelDto = STATE;
  let releasePut: (() => void) | null = null;
  let failNext = false;
  let gets = 0;
  mockFetch(async (call) => {
    if (call.method === "PUT") {
      const picked = (JSON.parse(String(call.init?.body)) as { model: string | null }).model;
      await new Promise<void>((resolve) => { releasePut = resolve; });
      state = { ...state, override: state.choices.flatMap((g) => g.models).find((m) => m.ref === picked) ?? null };
      return jsonResponse({ model: state });
    }
    gets += 1;
    if (failNext) return new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } });
    return jsonResponse({ model: state });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "the model is read");
  await openPicker(m.host, () => gets === 2, "the picker opens and reads");
  selectProviderTab("kilo");
  act(() => { pickerChoices()[1]!.click(); });
  await settleUntil(() => releasePut !== null, "the choice is on its way");
  await settleUntil(() => pickerChoices().length === 0, "the picker closes");
  await openPicker(m.host, () => true, "the picker opens again");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  await act(async () => { releasePut!(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  failNext = true;
  const before = gets;
  act(() => useThreadModelsStore.getState().changed("thr_1"));
  await settleUntil(() => gets > before, "the announced change is read, and fails");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5.5 · kilo");
});

describe("a paused model says until when", () => {
  const at = new Date(2026, 10, 25, 14, 5).toISOString();
  const pausedState: ThreadModelDto = {
    ...STATE,
    default: { ...STATE.default, pausedUntil: at },
    choices: [
      { providerName: "provider-1", models: [{ ...ref("provider-1", "anthropic/claude-opus-5-5"), pausedUntil: at }, ref("provider-1", "openai/gpt-6.1-sol")] },
      STATE.choices[1]!
    ]
  };

  test("its note, and none for a model that is not paused", () => {
    expect(pausedNote({ ...ref("p", "m"), pausedUntil: at })).toBe("paused until 14:05");
    expect(pausedNote(ref("p", "m"))).toBe(null);
  });

  test("in the popover: beside the paused choice, and after Default's model name", async () => {
    serve(pausedState);
    const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) !== null, "the model is read");
    await openPicker(m.host);
    const rows = pickerChoices().map((r) => r.textContent);
    expect(rows).toEqual([
      "Defaultanthropic/claude-opus-5-5 · paused until 14:05",
      "anthropic/claude-opus-5-5paused until 14:05",
      "openai/gpt-6.1-sol"
    ]);
  });

  test("on a phone: the same notes in the sheet", async () => {
    onCleanup(fakePhoneWidth());
    serve(pausedState);
    const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) !== null, "the model is read");
    await openPicker(m.host);
    const rows = pickerChoices().map((r) => r.textContent);
    expect(rows).toEqual([
      "Defaultanthropic/claude-opus-5-5 · paused until 14:05",
      "anthropic/claude-opus-5-5paused until 14:05",
      "openai/gpt-6.1-sol"
    ]);
  });
});
