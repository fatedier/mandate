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
import { mount, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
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
  const pinned = new Set<string>();
  const calls = mockFetch((call) => {
    if (call.url === "/api/settings/pinned-models") {
      if (call.method === "PUT") {
        const body = JSON.parse(String(call.init?.body)) as { ref?: string; pinned?: boolean | string[] };
        if (typeof body.ref === "string" && typeof body.pinned === "boolean") {
          if (body.pinned) pinned.add(body.ref);
          else pinned.delete(body.ref);
        }
      }
      return jsonResponse({ ok: true, pinned: [...pinned] });
    }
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

const puts = (calls: FetchCall[]) =>
  calls.filter((c) => c.method === "PUT" && c.url !== "/api/settings/pinned-models").map((c) => JSON.parse(String(c.init?.body)) as unknown);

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

test("search ignores IME Enter/Escape, closes on first Escape with a query, and navigates across Default and choices", async () => {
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

  // During IME composition, Enter does not pick a matching model and Escape does not close the popover.
  setSearch("swift");
  act(() => {
    input.focus();
    input.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(puts(calls)).toStrictEqual([]);
  expect(pickerChoices().length).toBe(1);
  act(() => { input.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true })); });

  // Once composition ends, the first Escape closes the popover immediately even with a non-empty query.
  pressEscape();
  await settleUntil(() => pickerChoices().length === 0, "first Escape closes popover");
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

describe("a paused model says until when", () => {
  const at = new Date(2026, 10, 25, 14, 5).toISOString();
  test("its note, and none for a model that is not paused", () => {
    expect(pausedNote({ ...ref("p", "m"), pausedUntil: at })).toBe("paused until 14:05");
    expect(pausedNote(ref("p", "m"))).toBe(null);
  });

  test("an idle Default thread with a paused primary shows the active pausedFallback model and refreshes on modelPausesChanged SSE", async () => {
    const pausedState: ThreadModelDto = {
      ...DEFAULT_SETTINGS,
      default: { ...ref("agy", "gemini-4-neon"), pausedUntil: at },
      pausedFallback: { ref: "droid/claude-opus-5-5", providerName: "droid", model: "claude-opus-5-5" },
      override: null,
      choices: [
        { providerName: "agy", models: [{ ...ref("agy", "gemini-4-neon"), pausedUntil: at }] },
        { providerName: "droid", models: [ref("droid", "claude-opus-5-5")] }
      ]
    };
    let current = pausedState;
    mockFetch((call) => {
      if (call.url === "/api/settings/pinned-models") return jsonResponse({ ok: true, pinned: [] });
      return jsonResponse({ model: current });
    });
    const m = mount(<ThreadModelControl threadId="thr_p" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) === "claude-opus-5-5 · droid", "paused fallback model is shown");
    expect(button(m.host)?.title).toBe("droid/claude-opus-5-5");
    expect(m.host.querySelector('[data-slot="thread-model-effort"]') === null).toBe(true);
    expect(defaultChoiceParts(pausedState)).toEqual({ name: "claude-opus-5-5", provider: "droid", paused: "fallback" });

    // Recovering the pause triggers a refresh via modelPausesChanged SSE back to primary.
    current = {
      ...pausedState,
      default: ref("agy", "gemini-4-neon"),
      pausedFallback: undefined
    };
    const source = new EventTarget() as EventSource;
    attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
    act(() => {
      source.dispatchEvent(new MessageEvent(SSE_EVENTS.modelPausesChanged, { data: JSON.stringify({ ref: "agy/gemini-4-neon" }) }));
    });
    await settleUntil(() => nameShown(m.host) === "gemini-4-neon", "primary model returns after pause clears");
  });

  test("an idle thread re-reads automatically when a timed pause expires without an SSE event", async () => {
    const expiresAt = new Date(Date.now() + 40).toISOString();
    const pausedState: ThreadModelDto = {
      ...DEFAULT_SETTINGS,
      default: { ...ref("agy", "gemini-4-neon"), pausedUntil: expiresAt },
      pausedFallback: { ref: "droid/claude-opus-5-5", providerName: "droid", model: "claude-opus-5-5" },
      override: null,
      choices: [
        { providerName: "agy", models: [{ ...ref("agy", "gemini-4-neon"), pausedUntil: expiresAt }] },
        { providerName: "droid", models: [ref("droid", "claude-opus-5-5")] }
      ]
    };
    const recoveredState: ThreadModelDto = {
      ...pausedState,
      default: ref("agy", "gemini-4-neon"),
      pausedFallback: undefined
    };
    let reads = 0;
    mockFetch((call) => {
      if (call.url === "/api/settings/pinned-models") return jsonResponse({ ok: true, pinned: [] });
      reads += 1;
      return jsonResponse({ model: reads === 1 ? pausedState : recoveredState });
    });
    const m = mount(<ThreadModelControl threadId="thr_exp" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) === "claude-opus-5-5 · droid", "initial paused fallback shown");
    await settleUntil(() => nameShown(m.host) === "gemini-4-neon", "primary returns automatically when timed pause expires");
  });

  test("an already-expired pausedUntil in an initial response triggers one immediate refresh without spinning", async () => {
    const expiredAt = new Date(Date.now() - 100).toISOString();
    const stalePaused: ThreadModelDto = {
      ...DEFAULT_SETTINGS,
      default: { ...ref("agy", "gemini-4-neon"), pausedUntil: expiredAt },
      pausedFallback: { ref: "droid/claude-opus-5-5", providerName: "droid", model: "claude-opus-5-5" },
      override: null,
      choices: [
        { providerName: "agy", models: [{ ...ref("agy", "gemini-4-neon"), pausedUntil: expiredAt }] },
        { providerName: "droid", models: [ref("droid", "claude-opus-5-5")] }
      ]
    };
    const recovered: ThreadModelDto = {
      ...stalePaused,
      default: ref("agy", "gemini-4-neon"),
      pausedFallback: undefined
    };
    let reads = 0;
    mockFetch((call) => {
      if (call.url === "/api/settings/pinned-models") return jsonResponse({ ok: true, pinned: [] });
      reads += 1;
      return jsonResponse({ model: reads === 1 ? stalePaused : recovered });
    });
    const m = mount(<ThreadModelControl threadId="thr_past" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) === "gemini-4-neon", "primary returns immediately for already-expired deadline");
    expect(reads).toBe(2);
  });

  test("transcript events refresh a paused thread's fallback preview when image eligibility changes", async () => {
    const textFallbackState: ThreadModelDto = {
      ...DEFAULT_SETTINGS,
      default: { ...ref("agy", "gemini-4-neon"), pausedUntil: at },
      pausedFallback: { ref: "main/text-only", providerName: "main", model: "text-only" },
      override: null,
      choices: [
        { providerName: "agy", models: [{ ...ref("agy", "gemini-4-neon"), pausedUntil: at }] },
        { providerName: "main", models: [ref("main", "text-only")] },
        { providerName: "backup", models: [ref("backup", "vision-2")] }
      ]
    };
    const visionFallbackState: ThreadModelDto = {
      ...textFallbackState,
      pausedFallback: { ref: "backup/vision-2", providerName: "backup", model: "vision-2" }
    };
    let current = textFallbackState;
    mockFetch((call) => {
      if (call.url === "/api/settings/pinned-models") return jsonResponse({ ok: true, pinned: [] });
      return jsonResponse({ model: current });
    });
    const m = mount(<ThreadModelControl threadId="thr_img" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) === "text-only · main", "initial text fallback shown");

    const source = new EventTarget() as EventSource;
    attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });

    // After an image turn finishes, agentWakeFinished refreshes to the vision fallback.
    current = visionFallbackState;
    act(() => {
      source.dispatchEvent(new MessageEvent(SSE_EVENTS.agentWakeFinished, {
        data: JSON.stringify({ threadId: "thr_img", wakeId: "wake_img", status: "finished" })
      }));
    });
    await settleUntil(() => nameShown(m.host) === "vision-2 · backup", "vision fallback shown after wake finishes");

    // After compaction removes old images, agentCompressionFinished refreshes back to text fallback.
    current = textFallbackState;
    act(() => {
      source.dispatchEvent(new MessageEvent(SSE_EVENTS.agentCompressionFinished, {
        data: JSON.stringify({ threadId: "thr_img", compressionId: "cmp_1" })
      }));
    });
    await settleUntil(() => nameShown(m.host) === "text-only · main", "text fallback restored after compaction");
  });

  test("tooltips show human provider display names instead of raw internal provider IDs", async () => {
    const internalIdState: ThreadModelDto = {
      ...DEFAULT_SETTINGS,
      default: {
        ref: "prv_unW0MZIfOcE/gemini-4-neon",
        providerId: "prv_unW0MZIfOcE",
        providerName: "agy",
        model: "gemini-4-neon",
        routeReasoningEffort: "high",
        routeServiceTier: "",
        serviceTiers: []
      },
      override: null,
      choices: [
        {
          providerId: "prv_unW0MZIfOcE",
          providerName: "agy",
          acpQuota: true,
          models: [
            {
              ref: "prv_unW0MZIfOcE/gemini-4-neon",
              providerId: "prv_unW0MZIfOcE",
              providerName: "agy",
              model: "gemini-4-neon",
              routeReasoningEffort: "high",
              routeServiceTier: "",
              serviceTiers: []
            }
          ]
        }
      ]
    };
    mockFetch((call) => {
      if (call.url === "/api/settings/pinned-models") return jsonResponse({ ok: true, pinned: [] });
      return jsonResponse({ model: internalIdState });
    });
    const m = mount(<ThreadModelControl threadId="thr_prv" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(() => nameShown(m.host) === "gemini-4-neon", "model shown");
    expect(button(m.host)?.title).toBe("agy/gemini-4-neon");
    expect(button(m.host)?.title.includes("prv_")).toBe(false);
    const quotaPill = m.host.querySelector<HTMLButtonElement>('[data-slot="acp-quota-pill"]');
    if (quotaPill) {
      expect(quotaPill.title.includes("prv_")).toBe(false);
      expect(quotaPill.title).toContain("agy");
    }
  });
});
