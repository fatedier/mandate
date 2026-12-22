import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { CanvasPage } from "@/routes/canvas/CanvasPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { TopBar } from "@/shell/TopBar";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { canvasTabId } from "@/lib/panel-tabs";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
/** The canvas page's title and controls live in the app's own header — the
 *  pane header on a desktop, the top bar on a phone — instead of a second
 *  header row under one that showed the canvas id. happy-dom does no layout:
 *  the half-width rule is asserted as the container classes that carry it. */


const report = {
  id: "cnv_Uy6tRe5wQa3", title: "Cache expiry investigation", kind: "report", html: "<p>ok</p>", contentRevision: 1,
  scope: "worker", scopeId: "wkr_1", projectId: "proj_1", projectName: "project-1", projectSlug: "md-project-1",
  // A name that is not its slug, so a link built from the name reads wrong.
  workerId: "wkr_1", workerName: "Evict hook", workerSlug: "evicthook", threadId: "thread_1",
  createdAt: "2026-09-28T00:00:00.000Z", updatedAt: "2026-09-28T00:00:00.000Z"
};

/** The canvas page under the app's header: the top bar on a phone, the pane
 *  header on a desktop. */
function page(path: string, phone: boolean) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <PaneHeaderSlotsProvider>
        {phone ? <TopBar /> : <PaneHeader />}
        <Routes>
          <Route path="/canvas/:canvasId" element={<CanvasPage />} />
          <Route path="*" element={null} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
}

test("phone: the menu's Refresh waits while the canvas is loading, as the button did", async () => {
  onCleanup(fakePhoneWidth());
  // The first read never answers: the page is loading.
  mockFetch(() => new Promise<Response>(() => {}));
  const { host } = await mountAsync(page(`/canvas/${report.id}`, true));
  const bar = host.querySelector("header")!;
  expect(bar.querySelector("h1")!.textContent).toBe("Loading canvas");
  await act(async () => {
    bar.querySelector('button[aria-label="Canvas menu"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });
  const refresh = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === "Refresh")!;
  expect(refresh.getAttribute("aria-disabled")).toBe("true");
});

test("a canvas that fails to load says why and can retry", async () => {
  let reads = 0;
  mockFetch(() => {
    reads++;
    return reads === 1 ? Response.json({ error: "database is locked" }, { status: 500 }) : Response.json({ canvas: report });
  });
  const { host } = await mountAsync(page(`/canvas/${report.id}`, false));
  await settle();
  const state = host.querySelector('[data-slot="state-message"]')!;
  expect(state.querySelector("h2")!.textContent).toBe("Couldn't load this canvas");
  expect(state.textContent).toContain("database is locked");
  await act(async () => { [...state.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click(); });
  await settle();
  expect(host.querySelector('[data-slot="state-message"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="pane-header"] h1')!.textContent).toBe("Cache expiry investigation");
});

test("desktop CanvasPage opens in personal agent side pane from header button and menu, while phone omits it", async () => {
  const prevAgent = usePersonalAgentStore.getState().agent;
  onCleanup(() => { usePersonalAgentStore.setState({ agent: prevAgent }); });
  usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Nova", questions: [], secretRequests: 0 } as never });
  useAgentPageUi.setState({ open: false, active: "page", tabs: [], narrow: false, narrowView: "chat" });
  mockFetch(() => Response.json({ canvas: report }));

  let currentPath = "";
  function PathProbe() {
    currentPath = useLocation().pathname;
    return null;
  }

  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[`/canvas/${report.id}`]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes>
          <Route path="/canvas/:canvasId" element={<CanvasPage />} />
          <Route path="*" element={null} />
        </Routes>
        <PathProbe />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();

  const headerBtn = host.querySelector<HTMLButtonElement>('[data-slot="canvas-open-in-agent"]');
  expect(headerBtn !== null).toBe(true);
  expect(headerBtn?.getAttribute("aria-label")).toBe("Open in Nova");

  // Also exposed inside the ··· menu.
  await act(async () => {
    host.querySelector('button[aria-label="Canvas menu"]')!.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })
    );
  });
  const menuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => el.textContent?.trim() === "Open in Nova"
  );
  expect(menuItem).toBeDefined();

  // Clicking the menu item opens the canvas tab beside Nova and navigates to /agent.
  await act(async () => { menuItem!.click(); });
  await settle();
  expect(currentPath).toBe("/agent");
  const ui = useAgentPageUi.getState();
  expect(ui.open).toBe(true);
  expect(ui.active).toBe(canvasTabId(report.id));
  expect(ui.narrowView).toBe("side");

  // Phone hides the side-pane button because phone personal-agent panels omit canvas tabs.
  onCleanup(fakePhoneWidth());
  const phone = await mountAsync(page(`/canvas/${report.id}`, true));
  await settle();
  expect(phone.host.querySelector('[data-slot="canvas-open-in-agent"]') === null).toBe(true);
});
