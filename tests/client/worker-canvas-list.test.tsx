import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { WorkerCanvasList } from "@/routes/window/WorkerCanvasList";
import { useWorkerCanvases } from "@/routes/window/use-worker-canvases";
import { useWorkItemsStore } from "@/store/work-items";
import type { WorkItemDto } from "@shared/api/work-items";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { ConfirmHost } from "@/components/ConfirmDialog";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
// Aliased: this file's own stub() stubs the fetch.
import { stub as partialDto } from "../helpers/typed.js";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { useAgentPageUi } from "@/store/agent-page-ui";

beforeEach(() => {
  useWorkItemsStore.setState({ items: new Map([["wi1", partialDto<WorkItemDto>({ id: "wi1", workerId: "f1" })]]) });
});
afterEach(() => {
  // Unmount before the work items the list reads are reset under it.
  runCleanups();
  useWorkItemsStore.setState({ items: new Map() });
});

/** The Reports tab and the Overview both hold the fetch and pass it down. */
function Reports() {
  return <WorkerCanvasList state={useWorkerCanvases("f1")} />;
}

/** The list has its answer: the Loading… line it shows until then is gone. */
const answered = (host: HTMLElement) => host.querySelector('[data-slot="loading-line"]') === null;

async function render() {
  const { host } = await mountAsync(<MemoryRouter><Reports /></MemoryRouter>);
  // The fetch goes out from a window.setTimeout inside the effect, which
  // React flushes only when the render act resolves: the wait is its own act.
  await settleUntil(() => answered(host), "the list's answer");
  return host;
}

test("an error is the inline error: a plain sentence, the server text below, and Retry fetches again", async () => {
  let calls = 0;
  mockFetch(() => {
    calls += 1;
    return calls === 1 ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ canvases: [] });
  });
  const el = await render();
  const failed = el.querySelector('[data-slot="inline-error"]');
  expect(failed === null).toBe(false);
  expect(failed!.getAttribute("role")).toBe("alert");
  expect(failed!.textContent).toContain("Couldn't load canvases.");
  // The server text is the small line, never the sentence.
  expect(failed!.querySelector("p")!.textContent).toBe("boom");
  const retry = [...failed!.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
  expect(retry === undefined).toBe(false);
  await act(async () => { retry.click(); });
  await settleUntil(() => calls === 2 && el.querySelector('[data-slot="canvas-empty"]') !== null, "the list fetched again");
  expect(calls).toBe(2);
  expect(el.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(el.querySelector('[data-slot="canvas-empty"]') === null).toBe(false);
});

const openMenu = async (button: Element) => {
  // Radix opens a menu on pointerdown, not click.
  await act(async () => { button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
};
const menuItem = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === name);

// A canvas deleted from a worker's list closes its tabs wherever they are:
// a thread's panel, the personal agent's side.
test("deleting a canvas closes its tabs in every panel", async () => {
  mockFetch((call) => {
    if (call.method === "DELETE") return jsonResponse({ ok: true });
    return jsonResponse({ canvases: [{ id: "cnv_old", title: "Old report", kind: "report", updatedAt: "2026-09-10T09:00:00.000Z" }] });
  });
  act(() => {
    useWorkerPanelStore.setState({ byThread: {
      thr_a: { open: true, tabs: ["f1", "canvas:cnv_old"], active: "canvas:cnv_old", workerTab: {} },
      thr_b: { open: true, tabs: ["canvas:cnv_keep", "canvas:cnv_old"], active: "canvas:cnv_keep", workerTab: {} }
    } });
    useAgentPageUi.setState({ tabs: ["canvas:cnv_old"], active: "canvas:cnv_old" });
  });
  onCleanup(() => {
    useWorkerPanelStore.setState({ byThread: {} });
    useAgentPageUi.setState({ tabs: [], active: "page" });
  });
  const { host } = await mountAsync(<MemoryRouter><Reports /><ConfirmHost /></MemoryRouter>);
  await settleUntil(() => answered(host), "the list's answer");
  await openMenu(host.querySelector('button[aria-label="Canvas actions: Old report"]')!);
  await act(async () => { menuItem("Delete canvas…")!.click(); });
  const dialog = document.querySelector('[role="dialog"]')!;
  await act(async () => { [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click(); });
  await settle();
  expect(useWorkerPanelStore.getState().get("thr_a")).toMatchObject({ tabs: ["f1"], active: "f1" });
  expect(useWorkerPanelStore.getState().get("thr_b")).toMatchObject({ tabs: ["canvas:cnv_keep"], active: "canvas:cnv_keep" });
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: [], active: "page" });
});
