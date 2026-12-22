import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { WindowDetailPage } from "@/routes/terminals/WindowDetailPage";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";

const DETAIL = {
  sessionName: "s", name: "main", windowId: "@9", index: 2, active: true,
  windowLayout: "abcd,80x24,0,0{40x24,0,0,1,40x24,40,0,2}",
  panes: [
    { paneId: "%1", index: 1, active: true, currentCommand: "zsh", currentPath: "/home/user/a", title: null, pid: 101, preview: "", metadata: { name: "N", description: "", updatedAt: "" } },
    { paneId: "%2", index: 2, active: false, currentCommand: "codex", currentPath: "/home/user/b", title: null, pid: 102, preview: "" }
  ]
};

function hasBoard(el: HTMLElement): boolean {
  return el.querySelector('[data-slot="pane-board"]') !== null;
}

beforeEach(() => {
  mockFetch(() => jsonResponse({ window: DETAIL }));
});

async function render() {
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/terminals/window/%409"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/terminals/window/:windowId" element={<WindowDetailPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return host;
}

/** The page's column: the header line's parent (the slot div and the page
 *  root are siblings under the host, so `firstElementChild` is the wrong one). */
function pageRoot(el: HTMLElement): Element {
  return el.querySelector('[data-slot="window-header"]')!.parentElement!;
}

test("desktop without a layout falls back to pane rows in the narrow column", async () => {
  mockFetch(() => jsonResponse({ window: { ...DETAIL, windowLayout: "" } }));
  const el = await render();
  expect(el.querySelector('[data-slot="pane-rows"]') === null).toBe(false);
  expect(el.querySelectorAll('[data-slot="pane-row"]').length).toBe(2);
  expect(hasBoard(el)).toBe(false);
  expect(pageRoot(el).className.split(/\s+/)).toContain("max-w-[1040px]");
  expect(el.querySelector('[data-slot="window-header"]')!.textContent).not.toContain("tap a pane");
});

test("a window that fails to load says why and can retry", async () => {
  let reads = 0;
  mockFetch(() => {
    reads++;
    return reads === 1 ? jsonResponse({ error: "tmux server not running" }, 500) : jsonResponse({ window: DETAIL });
  });
  const el = await render();
  const state = el.querySelector('[data-slot="state-message"]')!;
  expect(state.querySelector("h2")!.textContent).toBe("Couldn't load this window");
  expect(state.textContent).toContain("tmux server not running");
  await act(async () => { [...state.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click(); });
  await settle();
  expect(el.querySelector('[data-slot="state-message"]') === null).toBe(true);
  expect(el.querySelector('[data-slot="window-header"]') === null).toBe(false);
});

test("manual refresh spins the header button without flashing the loaded board back to a skeleton", async () => {
  let reads = 0;
  let releaseSecond: ((res: Response) => void) | null = null;
  mockFetch(() => {
    reads++;
    if (reads === 1) return jsonResponse({ window: DETAIL });
    return new Promise<Response>((resolve) => { releaseSecond = resolve; });
  });
  const el = await render();
  expect(hasBoard(el)).toBe(true);
  const refreshBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
  expect(refreshBtn.disabled).toBe(false);

  act(() => { refreshBtn.click(); });
  // While the refresh is in flight, the loaded board stays mounted and the Refresh button spins/disables.
  expect(hasBoard(el)).toBe(true);
  const refreshingBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Refreshing"]')!;
  expect(refreshingBtn.disabled).toBe(true);

  await act(async () => { releaseSecond!(jsonResponse({ window: { ...DETAIL, name: "renamed-win" } })); });
  await settle();
  expect(el.querySelector('[data-slot="window-header"]')!.textContent).toContain("s › renamed-win");
  expect(el.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.disabled).toBe(false);
});

test("navigating A -> B (unfinished) -> A shows inline error instead of hanging on loading if return fails", async () => {
  let aReads = 0;
  mockFetch(({ url }) => {
    if (url.includes("%409")) {
      aReads++;
      return aReads === 1 ? jsonResponse({ window: DETAIL }) : jsonResponse({ error: "tmux gone" }, 500);
    }
    return new Promise<Response>(() => {});
  });
  let goTo!: (path: string) => void;
  function NavHook() {
    goTo = useNavigate();
    return null;
  }
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/terminals/window/%409"]}>
      <PaneHeaderSlotsProvider>
        <NavHook />
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/terminals/window/:windowId" element={<WindowDetailPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  expect(hasBoard(host)).toBe(true);

  // Navigate to window B (stays pending) then back to window A (fails with 500).
  act(() => { goTo("/terminals/window/%4010"); });
  expect(hasBoard(host)).toBe(false);
  act(() => { goTo("/terminals/window/%409"); });
  await settle();
  const state = host.querySelector('[data-slot="state-message"]')!;
  expect(state.querySelector("h2")!.textContent).toBe("Couldn't load this window");
  expect(state.textContent).toContain("tmux gone");
});
