import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { api } from "@/lib/api-paths";
import { RoutingPane } from "@/routes/settings/RoutingPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import { useSettingsSearchStore } from "@/store/settings-search";
import type { SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settle, typeInto } from "../helpers/mount.js";
import { routingPage } from "../helpers/routing-page.js";

// Settings › Routing (v3): 5 core tier cards with nested role overrides,
// compound model/inheritance picker, vertical ordered stepper, immediate save,
// effort/tier auto-fix, Copy from…, Restore all + Undo toast, and mobile
// 250ms long-press drag (no mobile drag grip).

const sel = (model: string, reasoningEffort = "provider-default") => ({ model, reasoningEffort });

const ALL_ROUTES = [
  "manager",
  "worker",
  "personal",
  "voiceAssistant",
  "dream",
  "fast",
  "extraction",
  "page"
] as const;

function config(over: {
  fallbacks?: ReturnType<typeof sel>[];
  models?: Record<string, Array<string | { id: string; supportsReasoning?: boolean }>>;
  overrides?: Partial<Record<(typeof ALL_ROUTES)[number], boolean>>;
} = {}): SettingsConfigResponse {
  const models = over.models ?? {
    "provider-1": ["anthropic/claude-opus-5-5", "openai/gpt-6.1-sol", { id: "plain-fast", supportsReasoning: false }],
    kilo: ["anthropic/claude-opus-5.5", "x-ai/grok-4.7"],
    codex: ["gpt-6.1-sol"]
  };
  const types: Record<string, string> = { "provider-1": "openai-compatible", kilo: "kilo", codex: "codex", openai: "openai" };
  const fallbacks = over.fallbacks ?? [sel("kilo/anthropic/claude-opus-5.5", "xhigh"), sel("kilo/x-ai/grok-4.7", "high")];
  const firstProvider = Object.keys(models)[0]!;
  const firstEntry = models[firstProvider]![0]!;
  const firstId = typeof firstEntry === "string" ? firstEntry : firstEntry.id;
  const first = over.models ? `${firstProvider}/${firstId}` : "provider-1/anthropic/claude-opus-5-5";
  const modelOverrides = {
    manager: false,
    worker: true,
    personal: false,
    voiceAssistant: false,
    dream: false,
    fast: false,
    extraction: false,
    page: false,
    ...over.overrides
  };
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: { model: first, reasoningEffort: "xhigh", modelFallbacks: fallbacks },
      providers: Object.fromEntries(
        Object.entries(models).map(([name, entries]) => [
          name,
          {
            type: types[name] ?? "openai",
            baseURL: "",
            apiKeyConfigured: true,
            models: entries.map((entry) =>
              typeof entry === "string"
                ? { id: entry, input: ["text"] }
                : { id: entry.id, input: ["text"], supportsReasoning: entry.supportsReasoning }
            )
          }
        ])
      )
    },
    agent: {
      modelOverrides,
      managerModel: sel(first, "xhigh"),
      managerModelFallbacks: fallbacks,
      workerModel: sel("codex/gpt-6.1-sol", "high"),
      workerModelFallbacks: [sel("provider-1/openai/gpt-6.1-sol", "high")],
      personalModel: sel(first, "xhigh"),
      personalModelFallbacks: fallbacks,
      voiceAssistantModel: sel(first, "xhigh"),
      voiceAssistantModelFallbacks: fallbacks,
      dreamModel: sel(first, "xhigh"),
      dreamModelFallbacks: fallbacks,
      fastModel: sel(first, "xhigh"),
      fastModelFallbacks: fallbacks,
      extractionModel: sel(first, "xhigh"),
      extractionModelFallbacks: fallbacks,
      pageModel: sel(first, "xhigh"),
      pageModelFallbacks: fallbacks,
      decisionModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModelFallbacks: [],
      judgementLlmFollowFast: false
    }
  } as unknown as SettingsConfigResponse;
}

let host: HTMLElement;
let posts: Array<Record<string, any>> = [];
let failing = false;
let holding = false;
let held: Array<() => void> = [];

function applied(cfg: SettingsConfigResponse, patch: Record<string, any>): SettingsConfigResponse {
  const next = structuredClone(cfg) as any;
  if (patch.models?.default) {
    next.models.default = { ...next.models.default, ...patch.models.default };
    for (const route of ALL_ROUTES) {
      if (next.agent.modelOverrides?.[route]) continue;
      next.agent[`${route}Model`] = { model: next.models.default.model, reasoningEffort: next.models.default.reasoningEffort };
      next.agent[`${route}ModelFallbacks`] = next.models.default.modelFallbacks;
    }
  }
  for (const route of ALL_ROUTES) {
    if (!patch.agent || !(`${route}Model` in patch.agent)) continue;
    const own = patch.agent[`${route}Model`] !== null;
    next.agent.modelOverrides = { ...next.agent.modelOverrides, [route]: own };
    if (own) {
      next.agent[`${route}Model`] = patch.agent[`${route}Model`];
      next.agent[`${route}ModelFallbacks`] = patch.agent[`${route}ModelFallbacks`] ?? [];
    } else {
      const parentModel =
        route === "extraction" || (route === "page" && next.agent.modelOverrides.fast)
          ? next.agent.fastModel
          : { model: next.models.default.model, reasoningEffort: next.models.default.reasoningEffort };
      const parentFallbacks =
        route === "extraction" || (route === "page" && next.agent.modelOverrides.fast)
          ? next.agent.fastModelFallbacks
          : next.models.default.modelFallbacks;
      next.agent[`${route}Model`] = parentModel;
      next.agent[`${route}ModelFallbacks`] = parentFallbacks;
    }
  }
  return next;
}

async function render(cfg = config()): Promise<void> {
  posts = [];
  failing = false;
  holding = false;
  held = [];
  let current = cfg;
  mockFetch((call: FetchCall) => {
    if (call.url === api.settingsConfig && (call.init?.method ?? "GET") !== "GET") {
      const patch = JSON.parse(String(call.init!.body));
      posts.push(patch);
      const answer = failing ? jsonResponse({ ok: false, error: "settings file is read-only" }, 500) : null;
      if (!failing) current = applied(current, patch);
      const kept = current;
      if (holding) {
        return new Promise<Response>((resolve) => {
          held.push(() => resolve(answer ?? jsonResponse(kept)));
        });
      }
      return answer ?? jsonResponse(current);
    }
    return jsonResponse(current);
  });
  host = (await mountAsync(
    <MemoryRouter>
      <SettingsConfigProvider>
        <RoutingPane />
      </SettingsConfigProvider>
    </MemoryRouter>
  )).host;
  await settle();
}

const {
  lane,
  cards,
  titlesOf,
  pickerOptions,
  menuRadios,
  button,
  openLane,
  openNested,
  openTrigger,
  summary,
  toast
} = routingPage(() => host);

const pointerOpen = (el: HTMLElement) =>
  act(() => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });

const click = async (el: HTMLElement) => {
  act(() => el.click());
  await settle();
};

function mockRowRects(route: string) {
  const frames = Array.from(lane(route).querySelectorAll<HTMLElement>('[data-slot="step-card"]'));
  frames.forEach((frame, index) => {
    const left = 0;
    const top = index * 64;
    const width = 480;
    const height = 56;
    Object.defineProperty(frame, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) })
    });
  });
  return frames;
}

function dispatchTouch(target: EventTarget, type: "touchstart" | "touchmove" | "touchend", x: number, y: number) {
  const event = new window.Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
  const point = { identifier: 1, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y, target };
  const list = type === "touchend" ? [] : [point];
  Object.defineProperty(event, "touches", { configurable: true, value: list });
  Object.defineProperty(event, "targetTouches", { configurable: true, value: list });
  Object.defineProperty(event, "changedTouches", { configurable: true, value: [point] });
  target.dispatchEvent(event);
}

test("inline Service tier menu saves Ultrafast on ChatGPT plan and drops it when switched to an incompatible provider, with effort auto-fix toast", async () => {
  await render();
  await openLane("worker");
  const firstRow = lane("worker").querySelectorAll<HTMLElement>('[data-slot="step-card"]')[0]!;
  pointerOpen(firstRow.querySelector<HTMLElement>('[data-slot="step-tier"]')!);
  await settle();
  await click(menuRadios().find((r) => r.textContent?.trim() === "Ultrafast")!);
  expect(posts.at(-1)!.agent.workerModel).toMatchObject({ model: "codex/gpt-6.1-sol", serviceTier: "ultrafast" });
  expect(firstRow.querySelector('[data-slot="step-tier"]')?.textContent).toContain("Ultrafast");
  // Expanded RouteChain cards omit a duplicate header primary-model dropdown.
  expect(lane("worker").querySelector('[data-slot="section-header"] [data-slot="compound-trigger"]') === null).toBe(true);

  // Switch step 0 to plain-fast (supportsReasoning: false, openai-compatible without ultrafast).
  await click(cards("worker")[0]!);
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "provider-1/plain-fast")!);
  expect(posts.at(-1)!.agent.workerModel).toEqual({
    model: "provider-1/plain-fast",
    reasoningEffort: "provider-default"
  });
  expect(toast()?.textContent).toContain("Effort cleared");
  expect(toast()?.textContent).toContain("Service tier cleared");
});

test("Move up/down reorders steps and Remove drops a step immediately with Undo toast", async () => {
  await render();
  await openLane("default");
  const rows = () => Array.from(lane("default").querySelectorAll<HTMLElement>('[data-slot="step-card"]'));
  expect(titlesOf("default")).toEqual([
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/anthropic/claude-opus-5.5",
    "kilo/x-ai/grok-4.7"
  ]);

  await click(rows()[2]!.querySelector<HTMLButtonElement>('[aria-label="Move step up"]')!);
  expect(titlesOf("default")).toEqual([
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/x-ai/grok-4.7",
    "kilo/anthropic/claude-opus-5.5"
  ]);
  expect(posts.at(-1)!.models.default.modelFallbacks).toEqual([
    sel("kilo/x-ai/grok-4.7", "high"),
    sel("kilo/anthropic/claude-opus-5.5", "xhigh")
  ]);

  // Remove step 0 -> step 1 becomes primary, and Undo restores it.
  await click(rows()[0]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!);
  expect(titlesOf("default")).toEqual(["kilo/x-ai/grok-4.7", "kilo/anthropic/claude-opus-5.5"]);
  expect(posts.at(-1)!.models.default.model).toBe("kilo/x-ai/grok-4.7");
  expect(toast()?.textContent).toContain("Removed");
  await click(button(toast(), "Undo")!);
  expect(titlesOf("default")).toEqual([
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/x-ai/grok-4.7",
    "kilo/anthropic/claude-opus-5.5"
  ]);
});

test("desktop mouse drag reorders vertically; touch swipe does not reorder", async () => {
  await render();
  await openLane("default");
  const frames = mockRowRects("default");
  const handles = Array.from(lane("default").querySelectorAll<HTMLElement>("[data-drag-handle]"));
  expect(handles).toHaveLength(3);
  // Mobile hides the drag grip so touch scrolling never accidentally drags.
  expect(handles[0]!.className).toContain("pointer-coarse:hidden");

  // Quick vertical swipe does not reorder.
  act(() => {
    dispatchTouch(frames[0]!, "touchstart", 120, 20);
    dispatchTouch(document, "touchmove", 120, 160);
    dispatchTouch(document, "touchend", 120, 160);
  });
  await settle();
  expect(titlesOf("default")).toEqual([
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/anthropic/claude-opus-5.5",
    "kilo/x-ai/grok-4.7"
  ]);

  // Mouse drag moves step 2 to step 0.
  act(() => {
    frames[2]!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 120, clientY: 156 }));
    document.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: 120, clientY: 20 }));
  });
  act(() => {
    document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, clientX: 120, clientY: 20 }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
  await settle();
  expect(titlesOf("default")).toEqual([
    "kilo/x-ai/grok-4.7",
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/anthropic/claude-opus-5.5"
  ]);
  expect(posts.at(-1)!.models.default.model).toBe("kilo/x-ai/grok-4.7");
});

test("nested roles live inside Default, Fast tasks is a single tier with legacy override cleanup, and Restore all resets overrides with Undo", async () => {
  await render();
  // Fast tasks no longer exposes separate Memory extraction / Page updates sub-rows.
  await openNested("fast");
  expect(host.querySelector('[data-slot="nested-roles"]') === null).toBe(true);
  expect(host.querySelector('[data-route="extraction"]') === null).toBe(true);
  expect(host.querySelector('[data-route="page"]') === null).toBe(true);
  expect(host.querySelector('[data-route="fast"]')?.textContent).toContain("memory extraction");
  expect(host.querySelector('[data-route="fast"]')?.textContent).toContain("page updates");
  await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);

  // Customize Managers and Personal agent inside Default -> saves immediately and counts on Default's override pill.
  await openTrigger("manager");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/x-ai/grok-4.7")!);
  expect(posts.at(-1)).toEqual({
    agent: {
      managerModel: sel("kilo/x-ai/grok-4.7"),
      managerModelFallbacks: []
    }
  });
  await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);
  expect(host.querySelector('[data-routing-item="default"] [data-slot="tier-override-pill"]')?.textContent).toBe("1 override");

  await openTrigger("personal");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "codex/gpt-6.1-sol")!);
  expect(posts.at(-1)).toEqual({
    agent: {
      personalModel: sel("codex/gpt-6.1-sol"),
      personalModelFallbacks: []
    }
  });

  // Back to Routing overview: Restore all shows total nested role overrides (2) and resets both in one patch.
  await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);
  const restoreBtn = host.querySelector<HTMLButtonElement>('[data-slot="restore-all-overrides"]')!;
  expect(restoreBtn.textContent).toContain("Restore all (2)");
  await click(restoreBtn);
  expect(posts.at(-1)).toEqual({
    agent: {
      personalModel: null,
      personalModelFallbacks: null,
      managerModel: null,
      managerModelFallbacks: null
    }
  });
  expect(host.querySelector('[data-slot="restore-all-overrides"]') === null).toBe(true);

  // Undo brings both role overrides back.
  await click(button(toast(), "Undo")!);
  expect(host.querySelector('[data-slot="restore-all-overrides"]')?.textContent).toContain("Restore all (2)");
});

test("rapid consecutive removals while an earlier POST is in flight compose on pending state without resurrecting removed steps", async () => {
  await render();
  await openLane("default");
  const rows = () => Array.from(lane("default").querySelectorAll<HTMLElement>('[data-slot="step-card"]'));
  expect(titlesOf("default")).toEqual([
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/anthropic/claude-opus-5.5",
    "kilo/x-ai/grok-4.7"
  ]);

  holding = true;
  // Remove step #3 (grok-4.7), then immediately remove step #2 (claude-opus-5.5) before POST #1 resolves.
  act(() => rows()[2]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!.click());
  await settle();
  expect(titlesOf("default")).toEqual([
    "provider-1/anthropic/claude-opus-5-5",
    "kilo/anthropic/claude-opus-5.5"
  ]);
  act(() => rows()[1]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!.click());
  await settle();
  expect(titlesOf("default")).toEqual(["provider-1/anthropic/claude-opus-5-5"]);

  // Release both queued POSTs and verify the final saved chain has only step #1.
  holding = false;
  while (held.length > 0) {
    const release = held.shift()!;
    act(() => release());
    await settle();
  }
  expect(posts).toHaveLength(2);
  expect(posts[0]!.models.default.modelFallbacks).toEqual([sel("kilo/anthropic/claude-opus-5.5", "xhigh")]);
  expect(posts[1]!.models.default.modelFallbacks).toEqual([]);
  expect(titlesOf("default")).toEqual(["provider-1/anthropic/claude-opus-5-5"]);
});

test("failed save shows InlineError with Retry inside the affected tier card", async () => {
  await render();
  await openTrigger("dream");
  failing = true;
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/x-ai/grok-4.7")!);
  const err = lane("dream").querySelector<HTMLElement>('[data-slot="inline-error"]');
  expect(err?.textContent).toContain("Couldn't save routing change.");
  failing = false;
  await click(button(err, "Retry")!);
  expect(lane("dream").querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(posts.at(-1)).toEqual({
    agent: {
      dreamModel: sel("kilo/x-ai/grok-4.7"),
      dreamModelFallbacks: []
    }
  });
});

test("rail live filter surfaces matching nested roles and jumps straight to their detail view", async () => {
  await render();
  const filterInput = host.querySelector<HTMLInputElement>('[aria-label="Filter routing roles or models"]')!;
  await typeInto(filterInput, "voice");
  await settle();
  const hit = host.querySelector<HTMLButtonElement>('[data-role-hit="voiceAssistant"]');
  expect(hit !== null).toBe(true);
  expect(host.querySelector('[data-routing-item="worker"]') === null).toBe(true);
  await click(hit!);
  expect(host.querySelector('[data-route="voiceAssistant"]') !== null).toBe(true);
});

test("ACP models are selectable on default/dream/fast while voiceAssistant stays native-only", async () => {
  const cfg = config({
    models: {
      agy: ["gemini-2.5-pro"],
      work: ["gpt-5.5"]
    },
    fallbacks: []
  });
  cfg.models.providers.agy!.type = "acp";
  cfg.models.providers.agy!.name = "Antigravity CLI";
  cfg.models.providers.agy!.acp = { preset: "agy", command: "agy", args: ["acp"] };
  cfg.agent.voiceAssistantModel = { model: "", reasoningEffort: "provider-default" };
  cfg.agent.voiceAssistantModelFallbacks = [];
  cfg.agent.modelOverrides.voiceAssistant = false;
  await render(cfg);

  // Default, Dream, and Fast tasks allow ACP models in compound picker.
  for (const route of ["default", "dream", "fast"] as const) {
    await openTrigger(route);
    expect(pickerOptions().some((el) => el.getAttribute("data-ref") === "agy/gemini-2.5-pro")).toBe(true);
    await click(document.querySelector<HTMLButtonElement>('[data-slot="route-model-picker"] [data-slot="dialog-close"]')!);
  }

  // Voice assistant on an ACP-only Default route shows Needs API model and excludes ACP from picker.
  await openNested("default");
  expect(lane("voiceAssistant").querySelector('[data-slot="route-warning"]')?.textContent).toContain("Needs API model");
  await openTrigger("voiceAssistant");
  expect(pickerOptions().some((el) => el.getAttribute("data-ref") === "agy/gemini-2.5-pro")).toBe(false);
  expect(pickerOptions().some((el) => el.getAttribute("data-ref") === "work/gpt-5.5")).toBe(true);

  // Even after overriding Voice assistant to a native API model, reopening its picker previews
  // the true inherited destination ("No direct API model in Default"), not the custom override.
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "work/gpt-5.5")!);
  await openTrigger("voiceAssistant");
  const followOption = pickerOptions().find((el) => el.getAttribute("data-picker-option") === "follow-parent");
  expect(followOption?.textContent).toContain("No direct API model in Default");
  expect(followOption?.textContent).not.toContain("gpt-5.5");
});

test("a superseded failure from an earlier queued edit does not leave a stale Retry over a newer successful save", async () => {
  await render();
  await openLane("default");
  const rows = () => Array.from(lane("default").querySelectorAll<HTMLElement>('[data-slot="step-card"]'));

  holding = true;
  failing = true;
  act(() => rows()[2]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!.click());
  await settle();
  failing = false;
  act(() => rows()[1]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!.click());
  await settle();

  holding = false;
  while (held.length > 0) {
    const release = held.shift()!;
    act(() => release());
    await settle();
  }
  expect(titlesOf("default")).toEqual(["provider-1/anthropic/claude-opus-5-5"]);
  expect(lane("default").querySelector('[data-slot="inline-error"]') === null).toBe(true);
});

test("a newer edit to the same route invalidates its Undo toast, while undoing Default preserves newer sibling edits to Workers", async () => {
  await render();
  await openLane("default");
  const rows = () => Array.from(lane("default").querySelectorAll<HTMLElement>('[data-slot="step-card"]'));

  // 1. Removing a Default fallback shows Undo; editing Default again immediately invalidates that Undo toast.
  await click(rows()[2]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!);
  expect(toast()?.textContent).toContain("Removed");
  await openTrigger("default");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "codex/gpt-6.1-sol")!);
  expect(toast() === null).toBe(true);

  // 2. Removing another Default fallback, then editing Workers, then clicking Undo on Default while held
  // must keep Workers' newly saved primary model as the optimistic base.
  await click(rows()[1]!.querySelector<HTMLButtonElement>('[aria-label^="Remove "]')!);
  expect(toast()?.textContent).toContain("Removed");

  await openTrigger("worker");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/x-ai/grok-4.7")!);
  expect(titlesOf("worker")[0]).toBe("kilo/x-ai/grok-4.7");

  holding = true;
  await click(button(toast(), "Undo")!);
  // While Default Undo is in flight, Workers still shows grok-4.7 (never reverted to stale codex/gpt-6.1-sol).
  expect(titlesOf("worker")[0]).toBe("kilo/x-ai/grok-4.7");

  holding = false;
  while (held.length > 0) {
    const release = held.shift()!;
    act(() => release());
    await settle();
  }
  expect(titlesOf("worker")[0]).toBe("kilo/x-ai/grok-4.7");
});

test("pending Restore all does not emit a stale Undo toast after an affected role is customized, and closing the picker restores focus to its trigger", async () => {
  await render();
  await openTrigger("manager");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/x-ai/grok-4.7")!);
  await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);
  expect(host.querySelector('[data-slot="restore-all-overrides"]')?.textContent).toContain("Restore all (1)");

  // Start Restore all while held, then customize Managers before Restore all resolves.
  holding = true;
  act(() => host.querySelector<HTMLButtonElement>('[data-slot="restore-all-overrides"]')!.click());
  await settle();
  await openTrigger("manager");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "codex/gpt-6.1-sol")!);

  holding = false;
  while (held.length > 0) {
    const release = held.shift()!;
    act(() => release());
    await settle();
  }
  // Restore all was superseded by the newer Managers edit, so no stale Restore-all Undo toast appears.
  expect(toast() === null).toBe(true);
  expect(summary("manager")).toContain("gpt-6.1-sol");

  // Focus restoration: opening the picker from a focused trigger returns focus to it on close,
  // replacing a chain step's model returns focus to the replacement step button, and choosing
  // a model for an inherited tier moves focus to the newly mounted primary step button.
  await openLane("default");
  expect(lane("default").querySelector('[data-slot="section-header"] [data-slot="compound-trigger"]') === null).toBe(true);
  const triggerBtn = lane("personal").querySelector<HTMLButtonElement>('[data-slot="section-header"] [data-slot="compound-trigger"]')!;
  act(() => triggerBtn.focus());
  await click(triggerBtn);
  await click(document.querySelector<HTMLButtonElement>('[data-slot="route-model-picker"] [data-slot="dialog-close"]')!);
  expect(document.activeElement === triggerBtn).toBe(true);

  const step0 = cards("default")[0]!;
  act(() => step0.focus());
  await click(step0);
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "codex/gpt-6.1-sol")!);
  expect(document.activeElement === cards("default")[0]).toBe(true);
  expect(document.activeElement?.getAttribute("title")).toBe("codex/gpt-6.1-sol");

  await openLane("dream");
  const chooseDreamBtn = lane("dream").querySelector<HTMLButtonElement>('[data-slot="choose-model-btn"]')!;
  act(() => chooseDreamBtn.focus());
  await click(chooseDreamBtn);
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/x-ai/grok-4.7")!);
  expect(document.activeElement === cards("dream")[0]).toBe(true);
  expect(document.activeElement?.getAttribute("title")).toBe("kilo/x-ai/grok-4.7");
});

test("editing an unrelated nested role does not break another nested role's Undo or suppress its save error", async () => {
  await render();
  await openTrigger("personal");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/x-ai/grok-4.7")!);
  expect(summary("personal")).toContain("grok-4.7");

  // Reset Personal agent (shows Undo), then edit Managers (unrelated sibling nested role).
  await click(lane("personal").querySelector<HTMLButtonElement>('[aria-label="Reset Personal agent"]')!);
  expect(toast()?.textContent).toContain("Personal agent reset");

  await openTrigger("manager");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "codex/gpt-6.1-sol")!);
  expect(summary("manager")).toContain("gpt-6.1-sol");

  // Clicking Undo on Personal agent still works and preserves Managers' new model.
  await click(button(toast(), "Undo")!);
  expect(summary("personal")).toContain("grok-4.7");
  expect(summary("manager")).toContain("gpt-6.1-sol");

  // A failure on Personal agent is not suppressed when Managers saves concurrently.
  holding = true;
  failing = true;
  act(() => lane("personal").querySelector<HTMLButtonElement>('[aria-label="Reset Personal agent"]')!.click());
  await settle();
  failing = false;
  await openTrigger("manager");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "kilo/anthropic/claude-opus-5.5")!);

  holding = false;
  while (held.length > 0) {
    const release = held.shift()!;
    act(() => release());
    await settle();
  }
  expect(lane("personal").querySelector('[data-slot="inline-error"]')?.textContent).toContain("Couldn't save routing change.");
  expect(summary("manager")).toContain("claude-opus-5.5");
});

test("mobile Routing uses drill-down navigation without folds, supports 350ms long-press drag reorder, step actions menu, and BottomSheet picker", async () => {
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
    await render(config({ overrides: { personal: true } }));

    // Overview lists all 6 groups with no inline Fold accordions, no duplicate filter box,
    // and no verbose explanatory prose.
    expect(host.querySelector('[aria-label="Filter routing roles or models"]') === null).toBe(true);
    expect(host.querySelector('[data-slot="restore-all-overrides"]') !== null).toBe(true);
    expect(host.querySelectorAll('[data-routing-item]').length).toBe(6);
    expect(host.querySelectorAll('[data-slot="fold"]').length).toBe(0);
    expect(host.textContent).not.toContain("A model chosen in a thread overrides Routing");
    expect(host.textContent).not.toContain("2 slots");

    // Tapping Default drills into its detail page with ‹ Routing back bar and steps directly visible.
    await openLane("default");
    expect(host.querySelector('[data-slot="routing-back-bar"]')?.textContent).toContain("Routing");
    expect(lane("default").textContent).toContain("Failover · 3");
    expect(lane("default").textContent).not.toContain("Long-press a step to reorder");
    expect(lane("default").querySelectorAll("[data-drag-handle]").length).toBe(0);
    const stepActionBtns = Array.from(lane("default").querySelectorAll<HTMLButtonElement>('[data-slot="step-actions"]'));
    expect(stepActionBtns).toHaveLength(3);

    // Open step #3 actions menu -> Move up swaps steps 2 and 3.
    act(() => {
      stepActionBtns[2]!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      stepActionBtns[2]!.click();
    });
    await settle();
    const moveUpItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "Move up"
    );
    expect(moveUpItem).toBeDefined();
    await click(moveUpItem!);
    expect(titlesOf("default")).toEqual([
      "provider-1/anthropic/claude-opus-5-5",
      "kilo/x-ai/grok-4.7",
      "kilo/anthropic/claude-opus-5.5"
    ]);

    // Quick touch swipe (<350ms) does not reorder steps.
    const frames = mockRowRects("default");
    act(() => {
      dispatchTouch(frames[2]!, "touchstart", 120, 156);
      dispatchTouch(document, "touchmove", 120, 20);
      dispatchTouch(document, "touchend", 120, 20);
    });
    await settle();
    expect(titlesOf("default")).toEqual([
      "provider-1/anthropic/claude-opus-5-5",
      "kilo/x-ai/grok-4.7",
      "kilo/anthropic/claude-opus-5.5"
    ]);

    // Holding a step for >=350ms activates touch drag and reorders vertically on release.
    act(() => {
      dispatchTouch(frames[2]!, "touchstart", 120, 156);
    });
    const deadline = Date.now() + 800;
    while (Date.now() < deadline && document.querySelector("[data-dragging]") === null) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    expect(document.querySelector("[data-dragging]") !== null).toBe(true);
    act(() => {
      dispatchTouch(document, "touchmove", 120, 20);
    });
    act(() => {
      dispatchTouch(document, "touchend", 120, 20);
    });
    // Wait for dnd-kit's 50ms post-drag document click guard to detach.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    await settle();
    expect(titlesOf("default")).toEqual([
      "kilo/anthropic/claude-opus-5.5",
      "provider-1/anthropic/claude-opus-5-5",
      "kilo/x-ai/grok-4.7"
    ]);

    // Drilling into a customized nested role's chain shows ‹ Default back bar.
    await click(host.querySelector<HTMLButtonElement>('[data-role-open="personal"]')!);
    expect(host.querySelector('[data-slot="routing-back-bar"]')?.textContent).toContain("Default");
    expect(host.querySelector('[data-route="personal"]') !== null).toBe(true);
    await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);
    expect(host.querySelector('[data-route="default"]') !== null).toBe(true);

    // Tapping a step model button opens RouteModelPicker inside a vaul BottomSheet.
    await click(cards("default")[0]!);
    await settle();
    const pickerSheet = document.querySelector<HTMLElement>('[data-slot="route-model-picker"]');
    expect(pickerSheet !== null).toBe(true);
    expect(pickerSheet!.hasAttribute("data-vaul-drawer")).toBe(true);
    await click(pickerOptions().find((el) => el.getAttribute("data-ref") === "codex/gpt-6.1-sol")!);
    expect(titlesOf("default")[0]).toBe("codex/gpt-6.1-sol");
  } finally {
    window.matchMedia = origMatchMedia;
  }
});

test("global Settings search anchor opens the owning Routing group once without replaying on back navigation", async () => {
  await render();
  act(() => {
    useSettingsSearchStore.getState().requestAnchor("route-fast");
  });
  await settle();
  expect(host.querySelector('[data-route="fast"]') !== null).toBe(true);
  expect(useSettingsSearchStore.getState().targetAnchor).toBeNull();

  // Navigating back to the overview stays on the overview instead of bouncing back to Fast tasks.
  await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);
  expect(host.querySelector('[data-slot="routing-rail"]') !== null).toBe(true);
  expect(host.querySelector('[data-route="fast"]') === null).toBe(true);
});

test("navigating away from a role chain while its step picker is open closes the picker instead of retargeting it", async () => {
  await render(config({ overrides: { personal: true } }));
  await openLane("personal");
  // Open step #1 picker inside Personal agent's chain.
  await click(cards("personal")[0]!);
  expect(document.querySelector('[data-slot="route-model-picker"]') !== null).toBe(true);

  // Navigate back to Default while the picker is still open -> picker must unmount cleanly.
  await click(host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!);
  expect(host.querySelector('[data-route="default"]') !== null).toBe(true);
  expect(document.querySelector('[data-slot="route-model-picker"]') === null).toBe(true);
});

test("cross-tier replacement in split mode resets stale parent history before narrowing back to stacked", async () => {
  const OriginalResizeObserver = globalThis.ResizeObserver;
  const observers: Array<() => void> = [];
  class FakeResizeObserver {
    private cb: () => void;
    constructor(cb: ResizeObserverCallback) {
      this.cb = () => cb([], this as unknown as ResizeObserver);
    }
    observe() {
      observers.push(this.cb);
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

  try {
    let width = 390;
    await render(config({ overrides: { personal: true, manager: true } }));
    const root = host.querySelector<HTMLElement>('[data-slot="routing-pane"]')!;
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => width });
    const resizeTo = async (next: number) => {
      width = next;
      act(() => {
        for (const cb of observers) cb();
      });
      await settle();
    };
    await resizeTo(390);

    // 1. In stacked mode, drill into Default -> Personal agent (history[-1] is Default).
    await click(host.querySelector<HTMLButtonElement>('[data-routing-item="default"]')!);
    await click(host.querySelector<HTMLButtonElement>('[data-role-open="personal"]')!);
    expect(host.querySelector('[data-route="personal"]') !== null).toBe(true);
    expect(host.querySelector('[data-route="personal"] [data-slot="section-header"] [data-slot="compound-trigger"]') === null).toBe(true);

    // 2. Widen into split mode and switch to Fast tasks (replaces current entry).
    await resizeTo(900);
    expect(root.getAttribute("data-layout")).toBe("split");
    await click(host.querySelector<HTMLButtonElement>('[data-routing-item="fast"]')!);
    expect(host.querySelector('[data-route="fast"]') !== null).toBe(true);

    // 3. Narrow back to stacked mode: the "Routing" back button must return to the overview, not stale Default.
    await resizeTo(390);
    expect(root.getAttribute("data-layout")).toBe("stacked");
    const overviewBack = host.querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button')!;
    expect(overviewBack.textContent).toContain("Routing");
    await click(overviewBack);
    expect(host.querySelector('[data-slot="routing-rail"]') !== null).toBe(true);
    expect(host.querySelector('[data-route="default"]') === null).toBe(true);
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
  }
});
