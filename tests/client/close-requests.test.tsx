import { expect, spyOn, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { CloseRequests } from "@/lib/close-requests";
import { CanvasModal } from "@/routes/canvas/CanvasPage";
import { onCleanup } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";

// The phone's Back closes what is open over the page, as Esc does, instead
// of leaving the page. The browser's side is HTML's CloseWatcher: Back
// closes the newest active watcher, or goes back in history when there is
// none.

class FakeCloseWatcher {
  static active: FakeCloseWatcher[] = [];
  onclose: ((event: Event) => void) | null = null;
  constructor() {
    FakeCloseWatcher.active.push(this);
  }
  destroy() {
    FakeCloseWatcher.active = FakeCloseWatcher.active.filter((watcher) => watcher !== this);
  }
}

function browserWithCloseWatcher() {
  FakeCloseWatcher.active = [];
  (globalThis as { CloseWatcher?: unknown }).CloseWatcher = FakeCloseWatcher;
  onCleanup(() => { delete (globalThis as { CloseWatcher?: unknown }).CloseWatcher; });
  const historyBack = spyOn(window.history, "back").mockImplementation(() => {});
  onCleanup(() => historyBack.mockRestore());
  return historyBack;
}

/** The phone's Back, as the browser handles it. */
async function back(): Promise<void> {
  const watcher = FakeCloseWatcher.active.pop();
  await act(async () => {
    if (watcher) watcher.onclose?.(new Event("close"));
    else window.history.back();
  });
  await settle();
}

// The canvas opens as a page of its own (a route) over the one it came from:
// Back closes it onto that page, one step, as its Close does.
test("Back closes the canvas modal onto the page it covered", async () => {
  const historyBack = browserWithCloseWatcher();
  mockFetch(() => jsonResponse({ canvas: {
    id: "cnv_a", title: "Report", kind: "report", html: "<title>x</title><p>x</p>", contentRevision: 1,
    scope: "manager", scopeId: null, projectId: null, projectName: null, projectSlug: null,
    workerId: null, workerName: null, workerSlug: null, threadId: "t1",
    createdAt: "2026-09-28T00:00:00.000Z", updatedAt: "2026-09-28T00:00:00.000Z"
  } }));
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/", "/canvas/cnv_a"]} initialIndex={1}>
      <Routes>
        <Route path="/" element={<p data-testid="home">home</p>} />
        <Route path="/canvas/:canvasId" element={<CanvasModal />} />
      </Routes>
    </MemoryRouter>
  );
  await settle();
  expect(FakeCloseWatcher.active).toHaveLength(1);
  await back();
  expect(document.querySelector('[role="dialog"][aria-label="Canvas"]') === null).toBe(true);
  expect(host.querySelector('[data-testid="home"]')).not.toBeNull();
  expect(historyBack).not.toHaveBeenCalled();
});

// Still mounted, already closed: the last overlay on its way out.
test("Back with nothing left open is the page's Back", async () => {
  const historyBack = browserWithCloseWatcher();
  await mountAsync(<CloseRequests />);
  await settle();
  expect(FakeCloseWatcher.active).toHaveLength(1);
  await back();
  expect(historyBack).toHaveBeenCalledTimes(1);
});
