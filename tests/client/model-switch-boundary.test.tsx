import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { ModelSwitchBoundary } from "../../src/client/routes/window/chat/ModelSwitchBoundary";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl";
import { useThreadModelsStore } from "../../src/client/store/thread-models";
import { mount, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";

describe("ModelSwitchBoundary and wake-causes visibility", () => {
  beforeEach(() => {
    useThreadModelsStore.setState({
      byThread: new Map(),
      revision: new Map(),
      latest: new Map(),
      applied: new Map(),
      staleBeforeTicket: new Map(),
      writes: new Map()
    });
  });

  afterEach(() => {
    runCleanups();
  });

  test("renders sticky switch boundary and sends PUT model=null on Switch back", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    mockFetch((call) => {
      calls.push({ url: call.url, method: call.method, body: call.init?.body ? JSON.parse(String(call.init.body)) : null });
      return jsonResponse({
        model: {
          default: { ref: "droid/opus", providerId: "droid", providerName: "droid", model: "opus", routeReasoningEffort: "provider-default", routeServiceTier: "", serviceTiers: [] },
          override: null,
          choices: [],
          reasoningEffort: null,
          serviceTier: null,
          routeReasoningEffort: "provider-default",
          routeServiceTier: "",
          serviceTiers: []
        }
      });
    });

    const host = mount(
      <ModelSwitchBoundary
        threadId="thr_42"
        notice={{
          fromRef: "droid/opus",
          toRef: "agy/gemini",
          fromLabel: "droid/opus",
          toLabel: "agy/gemini",
          fromKind: "acp",
          toKind: "acp",
          reason: "quota or rate limit",
          sticky: true
        }}
      />
    );

    expect(host.host.textContent).toContain(
      "Switched from droid/opus to agy/gemini (quota or rate limit) · locked for this thread"
    );

    const btn = host.host.querySelector("button")!;
    expect(btn.textContent).toBe("Switch back");
    await act(async () => {
      btn.click();
    });
    await settleUntil(() => host.host.querySelector("button") === null, "switch back button hides after unlock");

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: "/api/agents/threads/thr_42/model",
      method: "PUT",
      body: { model: null }
    });
  });

  test("hides Switch back button when threadModels store shows the sticky fallback is already cleared", () => {
    const defaultModel = {
      ref: "droid/opus",
      providerId: "droid",
      providerName: "droid",
      model: "opus",
      routeReasoningEffort: "provider-default" as const,
      routeServiceTier: "" as const,
      serviceTiers: []
    };
    useThreadModelsStore.getState().put(
      "thr_unlocked",
      {
        default: defaultModel,
        override: null,
        choices: [],
        reasoningEffort: null,
        serviceTier: null,
        routeReasoningEffort: "provider-default",
        routeServiceTier: "",
        serviceTiers: []
      },
      1
    );

    const host = mount(
      <ModelSwitchBoundary
        threadId="thr_unlocked"
        notice={{
          fromRef: "droid/opus",
          toRef: "agy/gemini",
          fromLabel: "droid/opus",
          toLabel: "agy/gemini",
          fromKind: "acp",
          toKind: "acp",
          reason: "timed out",
          sticky: true
        }}
      />
    );
    expect(host.host.textContent).toContain(
      "Switched from droid/opus to agy/gemini (timed out) · locked for this thread"
    );
    expect(host.host.querySelector("button") === null).toBe(true);

    // If the server later broadcasts a model change while no composer is mounted
    // (e.g. voice mode), the cached entry becomes stale and does not hide Switch back.
    act(() => {
      useThreadModelsStore.getState().changed("thr_unlocked");
    });
    expect(host.host.querySelector("button")?.textContent).toBe("Switch back");
  });

  test("ThreadModelControl queues explicit Default reset even while a settings-only edit is pending on a sticky fallback", async () => {
    const modelA = {
      ref: "droid/opus",
      providerId: "droid",
      providerName: "droid",
      model: "opus",
      routeReasoningEffort: "high" as const,
      routeServiceTier: "" as const,
      serviceTiers: []
    };
    const modelB = {
      ref: "agy/gemini",
      providerId: "agy",
      providerName: "agy",
      model: "gemini",
      routeReasoningEffort: "high" as const,
      routeServiceTier: "" as const,
      serviceTiers: []
    };
    const stickyState: Record<string, unknown> = {
      default: modelA,
      override: null,
      stickyFallback: { ref: "agy/gemini", providerId: "agy", providerName: "agy", model: "gemini" },
      choices: [
        { providerId: "droid", providerName: "droid", models: [modelA] },
        { providerId: "agy", providerName: "agy", models: [modelB] }
      ],
      reasoningEffort: null,
      serviceTier: null,
      routeReasoningEffort: "high",
      routeServiceTier: "",
      serviceTiers: []
    };
    let releaseSettingsPut!: () => void;
    const settingsGate = new Promise<void>((resolve) => {
      releaseSettingsPut = resolve;
    });
    const puts: Array<{ model?: string | null; reasoningEffort?: string | null }> = [];
    mockFetch(async (call) => {
      if (call.url.includes("pinned-models")) {
        return jsonResponse({ pinnedModels: [] });
      }
      if (call.method === "PUT") {
        const body = JSON.parse(String(call.init?.body)) as { model?: string | null; reasoningEffort?: string | null };
        puts.push(body);
        if (body.reasoningEffort !== undefined) {
          await settingsGate;
          return jsonResponse({ model: { ...stickyState, reasoningEffort: body.reasoningEffort } });
        }
        return jsonResponse({ model: { ...stickyState, stickyFallback: undefined } });
      }
      return jsonResponse({ model: stickyState });
    });

    const m = mount(<ThreadModelControl threadId="thr_sticky_pending_effort" wakeId={null} />);
    onCleanup(m.unmount);
    await settleUntil(
      () => m.host.querySelector<HTMLButtonElement>('[data-slot="thread-model-effort"]') !== null,
      "effort button mounts"
    );

    // Start a settings-only effort PUT while stickyFallback is active.
    act(() => {
      m.host.querySelector<HTMLButtonElement>('[data-slot="thread-model-effort"]')!.click();
    });
    await settleUntil(
      () => document.querySelector('[data-slot="thread-model-settings-panel"]') !== null,
      "effort panel opens"
    );
    const lowBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="thread-model-settings-panel"] button')]
      .find((b) => b.textContent === "Low");
    expect(lowBtn).toBeDefined();
    act(() => {
      lowBtn!.click();
    });
    await settleUntil(() => puts.length === 1, "settings PUT started");

    // While the settings PUT is still in flight, open the model picker and click Default.
    act(() => {
      m.host.querySelector<HTMLButtonElement>('[data-slot="thread-model"]')!.click();
    });
    await settleUntil(
      () => document.querySelectorAll('[data-slot="model-picker-surface"] [role="menuitemradio"]').length > 0,
      "picker opens"
    );
    const defaultRow = [...document.querySelectorAll<HTMLElement>('[data-slot="model-picker-surface"] [role="menuitemradio"]')]
      .find((r) => r.textContent?.includes("Default"));
    expect(defaultRow).toBeDefined();
    act(() => {
      defaultRow!.click();
    });

    releaseSettingsPut();
    await settleUntil(() => puts.length === 2, "explicit Default PUT queued behind settings PUT");

    expect(puts).toEqual([
      { model: null, reasoningEffort: "low" },
      { model: null }
    ]);
  });
});
