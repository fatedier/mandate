import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ActivityPage } from "@/routes/activity/ActivityPage";
import { activitySummaryCache } from "@/routes/activity/useActivitySummary";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  activitySummaryCache.clear();
});

async function renderLogs() {
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/activity?tab=logs"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <ActivityPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settleUntil(() => host.querySelector('[data-slot="log-filter-trigger"]') !== null, "logs tab mounted");
  await settle();
  return host;
}

async function openFilterField(host: HTMLElement, fieldKey: "model" | "purpose" | "status" | "q"): Promise<string[]> {
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="log-filter-trigger"]')!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>(`[data-filter-field="${fieldKey}"]`)!.click();
  });
  return [...document.querySelectorAll("[cmdk-item]")].map((item) => item.textContent ?? "");
}

test("Logs renders the aligned column header and lets readers clear an applied Call ID inline", async () => {
  const seenUrls: string[] = [];
  mockFetch(({ url }) => {
    seenUrls.push(url);
    if (url.includes("/api/activity/filter-options")) {
      return jsonResponse({ models: [], purposes: [] });
    }
    if (url.includes("/api/activity/calls")) {
      const q = new URL(url, "http://x").searchParams.get("q");
      return jsonResponse({
        calls: q
          ? []
          : [{
              id: "llm_1", purpose: "agent_wake_step", scopeType: null, scopeId: null, providerName: "gateway", provider: "openai-compatible",
              model: "vendor/recent", status: "succeeded", error: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
              startedAt: "2026-08-01T00:00:00.000Z", finishedAt: "2026-08-01T00:00:01.000Z", latencyMs: 1000,
              createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:01.000Z"
            }]
      });
    }
    return jsonResponse({ ok: true });
  });

  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/activity?tab=logs&q=llm_missing"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <ActivityPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settleUntil(() => host.textContent?.includes("No matching calls.") ?? false, "logs empty state mounted");

  // Filtered empty state includes an inline reset action and hides the list header.
  expect(host.querySelector('[data-slot="log-list-header"]') === null).toBe(true);
  expect(host.textContent).toContain("No matching calls.");
  expect(host.textContent).toContain("Clear filters");

  // Inline Call ID clear button removes the active query filter and reloads rows.
  const clearIdBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear call ID"]')!;
  expect(clearIdBtn === null).toBe(false);
  await act(async () => { clearIdBtn.click(); });
  await settle();
  await settle();

  expect(host.querySelector('[data-slot="log-list-header"]') === null).toBe(false);
  expect(host.querySelectorAll("[data-log-row]").length).toBe(1);
  expect(seenUrls.some((u) => u.includes("/api/activity/calls") && !u.includes("q="))).toBe(true);
});

test("a failed filtered request clears header loading indicators while keeping filters mounted", async () => {
  mockFetch(({ url }) => {
    if (url.includes("/api/activity/filter-options")) {
      return jsonResponse({
        models: [
          { provider: "gateway", model: "vendor/recent" },
          { provider: "gateway", model: "vendor/fail" }
        ],
        purposes: ["agent_wake_step"]
      });
    }
    if (url.includes("/api/activity/calls")) {
      if (url.includes("model=vendor%2Ffail")) {
        return jsonResponse({ error: "query timed out" }, 500);
      }
      return jsonResponse({
        calls: [{
          id: "llm_1", purpose: "agent_wake_step", scopeType: null, scopeId: null, providerName: "gateway", provider: "openai-compatible",
          model: "vendor/recent", status: "succeeded", error: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
          startedAt: "2026-08-01T00:00:00.000Z", finishedAt: "2026-08-01T00:00:01.000Z", latencyMs: 1000,
          createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:01.000Z"
        }]
      });
    }
    return jsonResponse({ ok: true });
  });

  const host = await renderLogs();
  // Default unfiltered view renders no active filter pill bar.
  expect(host.querySelector('[data-slot="log-filter-bar"]') === null).toBe(true);

  await openFilterField(host, "model");
  const failOption = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) => el.textContent === "gateway / vendor/fail")!;
  await act(async () => { failOption.click(); });
  await settle();
  await settle();

  expect(host.querySelector('[data-slot="inline-error"]')?.textContent).toContain("Couldn't load matching calls.");
  expect(host.querySelector('[data-slot="logs-loading"]') === null).toBe(true);
  expect(host.querySelector("header .animate-spin") === null).toBe(true);
  expect(host.querySelector("header")?.textContent).not.toContain("Loading…");
  expect(host.querySelector('[data-slot="log-filter-trigger"]') === null).toBe(false);
  expect(host.querySelector('[data-filter-pill="model"]')?.textContent).toContain("gateway / vendor/fail");
});

test("active filter pills open an in-place editor and Clear all dismisses the bar", async () => {
  mockFetch(({ url }) => {
    if (url.includes("/api/activity/filter-options")) {
      return jsonResponse({
        models: [
          { provider: "gateway", model: "vendor/a" },
          { provider: "gateway", model: "vendor/b" }
        ],
        purposes: ["agent_wake_step", "memory_dream"]
      });
    }
    if (url.includes("/api/activity/calls")) {
      return jsonResponse({
        calls: [{
          id: "llm_1", purpose: "agent_wake_step", scopeType: null, scopeId: null, providerName: "gateway", provider: "openai-compatible",
          model: "vendor/a", status: "succeeded", error: null, inputTokens: 100, outputTokens: 20, cacheReadTokens: 80,
          startedAt: "2026-08-01T00:00:00.000Z", finishedAt: "2026-08-01T00:00:01.000Z", latencyMs: 1000,
          createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:01.000Z"
        }]
      });
    }
    return jsonResponse({ ok: true });
  });

  const host = await renderLogs();
  expect(host.querySelector('[data-slot="log-filter-bar"]') === null).toBe(true);

  await openFilterField(host, "model");
  const modelA = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) => el.textContent === "gateway / vendor/a")!;
  await act(async () => { modelA.click(); });
  await settle();

  const pill = host.querySelector<HTMLButtonElement>('[data-filter-pill="model"]')!;
  expect(pill === null).toBe(false);
  expect(pill.textContent).toContain("gateway / vendor/a");

  // Click pill directly to switch to vendor/b in place.
  await act(async () => { pill.click(); });
  const modelB = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) => el.textContent === "gateway / vendor/b")!;
  expect(modelB === undefined).toBe(false);
  await act(async () => { modelB.click(); });
  await settle();
  expect(host.querySelector('[data-filter-pill="model"]')?.textContent).toContain("gateway / vendor/b");

  // Clear all removes active filters and hides the bar again.
  const clearAll = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="log-filter-bar"] button')].find((b) => b.textContent === "Clear all")!;
  await act(async () => { clearAll.click(); });
  await settle();
  expect(host.querySelector('[data-slot="log-filter-bar"]') === null).toBe(true);
});

test("switching between Model and Purpose editors resets search text", async () => {
  mockFetch(({ url }) => {
    if (url.includes("/api/activity/filter-options")) {
      return jsonResponse({
        models: [{ provider: "gateway", model: "vendor/a" }],
        purposes: ["agent_wake_step", "memory_dream"]
      });
    }
    if (url.includes("/api/activity/calls")) {
      return jsonResponse({ calls: [] });
    }
    return jsonResponse({ ok: true });
  });

  const host = await renderLogs();
  await openFilterField(host, "model");
  const modelSearch = document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(modelSearch, "vendor");
    modelSearch.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  expect([...document.querySelectorAll("[cmdk-item]")].map((el) => el.textContent)).toEqual(["gateway / vendor/a"]);

  // Switch to Purpose inside the open menu — search must reset so all purposes appear.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-filter-field="purpose"]')!.click();
  });
  const purposeSearch = document.querySelector<HTMLInputElement>('input[placeholder="Search purposes…"]')!;
  expect(purposeSearch.value).toBe("");
  expect([...document.querySelectorAll("[cmdk-item]")].map((el) => el.textContent)).toEqual([
    "agent_wake_step",
    "memory_dream"
  ]);
});

test("dismissing a Status pill by switching to Failed does not reopen the pill editor when Succeeded is re-selected", async () => {
  mockFetch(({ url }) => {
    if (url.includes("/api/activity/filter-options")) {
      return jsonResponse({ models: [], purposes: [] });
    }
    if (url.includes("/api/activity/calls")) {
      return jsonResponse({ calls: [] });
    }
    return jsonResponse({ ok: true });
  });

  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/activity?tab=logs&status=succeeded"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <ActivityPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  await settle();

  // Open the Status pill editor and switch to Failed (pill disappears as Failed preset takes over).
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-filter-pill="status"]')!.click();
  });
  expect(document.querySelector('[data-slot="log-filter-pill-editor"]') === null).toBe(false);
  const failedBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="log-filter-pill-editor"] button')].find(
    (b) => b.textContent === "Failed"
  )!;
  await act(async () => { failedBtn.click(); });
  await settle();
  expect(host.querySelector('[data-filter-pill="status"]') === null).toBe(true);
  expect(document.querySelector('[data-slot="log-filter-pill-editor"]') === null).toBe(true);

  // Re-select Succeeded via + Filter -> Status; only the filter menu should be open, never a stale pill editor.
  await openFilterField(host, "status");
  const succeededBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="log-filter-flyout"] button')].find(
    (b) => b.textContent === "Succeeded"
  )!;
  await act(async () => { succeededBtn.click(); });
  await settle();

  expect(host.querySelector('[data-filter-pill="status"]')?.textContent).toContain("succeeded");
  expect(document.querySelector('[data-slot="log-filter-pill-editor"]') === null).toBe(true);
});
