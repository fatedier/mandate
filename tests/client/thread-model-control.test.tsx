import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { ThreadModelDto } from "../../src/shared/api-contracts.js";
import { SSE_EVENTS } from "../../src/shared/api-contracts.js";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl.js";
import { choiceName, defaultChoiceNote, defaultChoiceParts, modelLabel, pausedNote, sharedModelShortNames } from "../../src/client/routes/window/chat/thread-model.js";
import { useThreadModelsStore } from "../../src/client/store/thread-models.js";
import { useWakeModelStore } from "../../src/client/store/wake-models.js";
import { attachSnapshotSseListeners } from "../../src/client/lib/snapshot-sse-listeners.js";
import { fetchThreadById } from "../../src/client/store/agent-chat-api.js";
import { mount, settleRounds, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";

// The composer's model: what the thread's turn calls now, else its pick,
// else its Default; a menu (a sheet on a phone) switches it.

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
  useThreadModelsStore.setState({ byThread: new Map(), revision: new Map(), latest: new Map(), applied: new Map(), writes: new Map() });
  useWakeModelStore.setState({ byWake: new Map(), told: 0, toldAt: new Map(), reads: 0, readAt: new Map() });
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
/** Opens the control's menu (Radix opens one on pointerdown) and waits for
 *  its rows, and for `also` when given. */
async function openMenu(host: HTMLElement, also: () => boolean = () => true, label = "the menu opens") {
  act(() => { button(host)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
  await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length > 0 && also(), label);
}
/** Escape closes the menu or the sheet: a pick no longer does. */
function pressEscape() {
  act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
}
const puts = (calls: FetchCall[]) => calls.filter((c) => c.method === "PUT").map((c) => JSON.parse(String(c.init?.body)) as unknown);

test("the name keeps gateway prefixes intact, and appends its provider when not Default's or when another provider offers the same model", () => {
  expect(modelLabel(STATE, null)).toBe("anthropic/claude-opus-5-5");
  expect(modelLabel({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") }, null)).toBe("openai/gpt-6.1-sol");
  expect(modelLabel(STATE, ref("kilo", "anthropic/claude-opus-5.5"))).toBe("anthropic/claude-opus-5.5 · kilo");
  expect(modelLabel({ ...STATE, override: ref("kilo", "acme/swift-2") }, ref("provider-1", "anthropic/claude-opus-5-5"))).toBe("anthropic/claude-opus-5-5");
  // Choice keeps full modelId intact, never stripping gateway prefixes.
  const twins = [ref("p", "openai/gpt-x"), ref("p", "azure/gpt-x"), ref("p", "anthropic/claude-y")];
  expect(twins.map((m) => choiceName(m))).toEqual(["openai/gpt-x", "azure/gpt-x", "anthropic/claude-y"]);
  // Cross-provider duplicate (including gateway prefix vs bare model id):
  // both providers share short name "gpt-6.2-sol", so Default's own model also shows its provider.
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
  // Unique model on Default's provider omits the provider suffix.
  expect(modelLabel({ ...sharedState, override: ref("provider-1", "deepseek/deepseek-flash") }, null)).toBe("deepseek/deepseek-flash");
  // Non-default provider still names its provider.
  expect(modelLabel({ ...sharedState, override: ref("codex", "gpt-6.2-sol") }, null)).toBe("gpt-6.2-sol · codex");
});

test("the composer names the Default, then the running turn's model, then the pick once the turn is over", async () => {
  serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  expect([nameShown(m.host), button(m.host)?.getAttribute("aria-label")]).toEqual(["openai/gpt-6.1-sol", "Model for this thread: openai/gpt-6.1-sol"]);
  m.rerender(<ThreadModelControl threadId="thr_1" wakeId="wake_1" />);
  act(() => useWakeModelStore.getState().set("wake_1", ref("kilo", "anthropic/claude-opus-5.5")));
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5.5 · kilo");
  // Another wake's model is not this turn's.
  act(() => useWakeModelStore.getState().set("wake_2", ref("kilo", "acme/swift-2")));
  expect(nameShown(m.host)).toBe("anthropic/claude-opus-5.5 · kilo");
  m.rerender(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  expect(nameShown(m.host)).toBe("openai/gpt-6.1-sol");
});

test("the menu offers Default and each provider's models, separated by provider, with provider badges on cross-provider duplicates", async () => {
  const calls = serve();
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  await openMenu(m.host);
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(items.map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([
    // The selected row says what it runs at: the route's High.
    ["Defaultanthropic/claude-opus-5-5High", "true"],
    ["anthropic/claude-opus-5-5", "false"],
    ["openai/gpt-6.1-sol", "false"],
    ["anthropic/claude-opus-5.5", "false"],
    ["acme/swift-2", "false"]
  ]);
  expect([...document.querySelectorAll('[data-slot="dropdown-menu-label"]')].map((l) => l.textContent)).toEqual(["Model for this thread", "provider-1", "kilo"]);
  // One separator after Default, one between provider-1 and kilo.
  expect(document.querySelectorAll('[data-slot="dropdown-menu-separator"]').length).toBe(2);
  expect(document.querySelectorAll('[data-slot="model-provider-badge"]').length).toBe(0);
  act(() => { items[3]!.click(); });
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5.5 · kilo", "the pick is named");
  expect(puts(calls)).toStrictEqual([{ model: "kilo/anthropic/claude-opus-5.5" }]);
});

test("duplicate short model names across providers show provider badges in the menu and sheet, and name Default's provider", async () => {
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
  await openMenu(m.host);
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(items.map((i) => i.textContent)).toEqual([
    "Defaultopenai/gpt-6.2-sol · provider-1High",
    "openai/gpt-6.2-solprovider-1",
    "deepseek/deepseek-flash",
    "gpt-6.2-solcodex"
  ]);
  // Default keeps its provider in a separate shrink-0 span so long model ids truncate first.
  expect(defaultChoiceParts(dupState)).toEqual({ name: "openai/gpt-6.2-sol", provider: "provider-1", paused: null });
  expect(items[0]!.querySelector('[data-slot="default-model-provider"]')?.textContent).toBe(" · provider-1");
  expect([...document.querySelectorAll('[data-slot="model-provider-badge"]')].map((b) => b.textContent)).toEqual(["provider-1", "codex"]);
});

test("on a phone the sheet separates provider groups and marks cross-provider duplicate models with their provider", async () => {
  onCleanup(fakePhoneWidth());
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
  act(() => { button(m.host)!.click(); });
  await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length > 0, "the sheet opens");
  expect(document.querySelectorAll('[data-slot="sheet-group-separator"]').length).toBe(2);
  expect([...document.querySelectorAll('[data-slot="model-provider-badge"]')].map((b) => b.textContent)).toEqual(["provider-1", "codex"]);
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(rows[0]!.querySelector('[data-slot="default-model-provider"]')?.textContent).toBe(" · provider-1");
  expect(rows.map((r) => r.textContent)).toEqual([
    "✓Defaultopenai/gpt-6.2-sol · provider-1",
    "openai/gpt-6.2-solprovider-1",
    "deepseek/deepseek-flash",
    "gpt-6.2-solcodex"
  ]);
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
  // Another thread's change: nothing to wait for, so the read it must not
  // start is given its few turns to show up.
  act(() => useThreadModelsStore.getState().changed("thr_other"));
  await settleRounds();
  expect(gets()).toBe(2);
});

test("on a phone the name opens a sheet of the same choices; Default sends null", async () => {
  onCleanup(fakePhoneWidth());
  const calls = serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  act(() => { button(m.host)!.click(); });
  await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length > 0, "the sheet opens");
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(rows.map((r) => [r.textContent, r.getAttribute("aria-checked")])).toEqual([
    ["Defaultanthropic/claude-opus-5-5", "false"],
    ["anthropic/claude-opus-5-5", "false"],
    ["✓openai/gpt-6.1-sol", "true"],
    ["anthropic/claude-opus-5.5", "false"],
    ["acme/swift-2", "false"]
  ]);
  act(() => { rows[0]!.click(); });
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "Default is named");
  expect(puts(calls)).toStrictEqual([{ model: null }]);
});

test("the stream tells each wake's model, drops it when the wake ends and all of them on a reconnect, and asks a changed thread again", () => {
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  const send = (type: string, data: unknown) => source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  const model = ref("kilo", "anthropic/claude-opus-5.5");
  send(SSE_EVENTS.agentWakeModel, { threadId: "thr_1", wakeId: "wake_1", model });
  send(SSE_EVENTS.agentWakeModel, { threadId: "thr_2", wakeId: "wake_2", model });
  expect([...useWakeModelStore.getState().byWake.keys()]).toEqual(["wake_1", "wake_2"]);
  send(SSE_EVENTS.agentWakeFinished, { threadId: "thr_1", wakeId: "wake_1", status: "finished" });
  expect([...useWakeModelStore.getState().byWake.keys()]).toEqual(["wake_2"]);
  source.dispatchEvent(new Event("open"));
  expect(useWakeModelStore.getState().byWake.size).toBe(0);
  send(SSE_EVENTS.agentThreadModelChanged, { threadId: "thr_1" });
  expect(useThreadModelsStore.getState().revision.get("thr_1")).toBe(1);
});

test("Default in the menu sends null, taking the thread back to its route's model", async () => {
  const calls = serve({ ...STATE, override: ref("provider-1", "openai/gpt-6.1-sol") });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) === "openai/gpt-6.1-sol", "the pick is read");
  await openMenu(m.host);
  const first = document.querySelector<HTMLElement>('[role="menuitemradio"]')!;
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
    // The read the menu's opening starts is slow.
    if (gets === 2) await new Promise<void>((resolve) => { release = resolve; });
    return jsonResponse({ model: seen });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) === "anthropic/claude-opus-5-5", "the model is read");
  await openMenu(m.host, () => release !== null, "the menu opens, its read held");
  act(() => { document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[3]!.click(); });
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
  useWakeModelStore.getState().set("wake_9", newer);
  release!();
  await read;
  expect(useWakeModelStore.getState().byWake.get("wake_9")).toEqual(newer);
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
  await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length > 0, "the sheet opens");
  act(() => { document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[2]!.click(); });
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
  expect(useWakeModelStore.getState().byWake.get("wake_9")).toEqual(newer);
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
  act(() => { button(m.host)!.click(); });
  await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length > 0, "the sheet opens");
  const rows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(rows().map((r) => r.tabIndex)).toEqual([-1, -1, 0, -1, -1]);
  const focused = () => (document.activeElement as HTMLElement | null)?.textContent ?? null;
  const key = (k: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
  act(() => { rows()[2]!.focus(); });
  key("ArrowDown");
  expect(focused()).toBe("anthropic/claude-opus-5.5");
  key("End");
  expect(focused()).toBe("acme/swift-2");
  key("ArrowDown");
  expect(focused()).toBe("Defaultanthropic/claude-opus-5-5");
  key("ArrowUp");
  expect(focused()).toBe("acme/swift-2");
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
      // The first write is slow to reach the server.
      if (held.length === 0) await new Promise<void>((resolve) => { held.push(resolve); });
      order.push(String(picked));
      state = { ...state, override: state.choices.flatMap((g) => g.models).find((m) => m.ref === picked) ?? null };
    }
    return jsonResponse({ model: state });
  });
  const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
  onCleanup(m.unmount);
  await settleUntil(() => nameShown(m.host) !== null, "the model is read");
  const pickNth = async (n: number) => {
    await openMenu(m.host);
    act(() => { document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[n]!.click(); });
    pressEscape();
    await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length === 0, "the menu closes");
  };
  await pickNth(2);
  await settleUntil(() => held.length === 1, "the first write is under way");
  await pickNth(3);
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
    // The first read is slow; the one the change's announcement starts fails.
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
      // Not saved yet: the server takes it when the test lets it.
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
  await openMenu(m.host, () => gets === 2, "the menu opens and reads");
  act(() => { document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[3]!.click(); });
  await settleUntil(() => releasePut !== null, "the choice is on its way");
  pressEscape();
  await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length === 0, "the menu closes");
  // The menu opened again before the server took the choice.
  await openMenu(m.host, () => true, "the menu opens again");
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
  // 14:05 here, whatever the zone the tests run in.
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

  test("in the menu: beside the paused choice, and after Default's model name", async () => {
    serve(pausedState);
    const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) !== null, "the model is read");
    await openMenu(m.host);
    const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map((r) => r.textContent);
    expect(rows).toEqual([
      "Defaultanthropic/claude-opus-5-5 · paused until 14:05High",
      "anthropic/claude-opus-5-5paused until 14:05",
      "openai/gpt-6.1-sol",
      "anthropic/claude-opus-5.5",
      "acme/swift-2"
    ]);
  });

  test("on a phone: the same notes in the sheet", async () => {
    onCleanup(fakePhoneWidth());
    serve(pausedState);
    const m = mount(<ThreadModelControl threadId="thr_1" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) !== null, "the model is read");
    act(() => { button(m.host)!.click(); });
    await settleUntil(() => document.querySelectorAll('[role="menuitemradio"]').length > 0, "the sheet opens");
    const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map((r) => r.textContent);
    expect(rows).toEqual([
      "✓Defaultanthropic/claude-opus-5-5 · paused until 14:05",
      "anthropic/claude-opus-5-5paused until 14:05",
      "openai/gpt-6.1-sol",
      "anthropic/claude-opus-5.5",
      "acme/swift-2"
    ]);
  });
});
