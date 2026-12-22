import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { CanvasModal, CanvasPage } from "@/routes/canvas/CanvasPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { ConfirmHost } from "@/components/ConfirmDialog";

let host: HTMLElement | null = null;

const canvas = (id: string) => ({
  id, title: `Report ${id}`, kind: "report", html: "<title>x</title><p>x</p>", contentRevision: 1,
  scope: "manager", scopeId: null, projectId: null, projectName: null, projectSlug: null,
  workerId: null, workerName: null, workerSlug: null, threadId: "t1",
  createdAt: "2026-09-28T00:00:00.000Z", updatedAt: "2026-09-28T00:00:00.000Z"
});

let go: (path: string) => void = () => {};
function Navigator() {
  const navigate = useNavigate();
  go = (path) => navigate(path);
  return null;
}

// In the document, not the mount: the modal is a dialog, drawn in a portal.
const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label="Canvas menu"]')!;
const openMenu = () => act(async () => { trigger().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
// The zoom the menu shows, between its - and + items; the menu is shut again after.
const shownZoom = async () => {
  await openMenu();
  const zoom = document.querySelector('[role="menu"] output')!.textContent;
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  return zoom;
};

test("every open of a canvas starts from its defaults, also when returning to one", async () => {
  mockFetch((call) => {
    const id = call.url.split("/").pop()!;
    return jsonResponse({ canvas: canvas(id) });
  });
  host = (await mountAsync(
    <MemoryRouter initialEntries={["/canvas/cnv_a"]}>
      <Navigator />
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes><Route path="/canvas/:canvasId" element={<CanvasPage />} /></Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  )).host;
  await settle();
  expect(await shownZoom()).toBe("100%");
  await openMenu();
  const preset = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.trim() === "125%")!;
  await act(async () => { preset.click(); });
  expect(await shownZoom()).toBe("125%");
  await act(async () => { go("/canvas/cnv_b"); });
  await settle();
  expect(await shownZoom()).toBe("100%");
  await act(async () => { go("/canvas/cnv_a"); });
  await settle();
  expect(await shownZoom()).toBe("100%");
});

test("Delete canvas… chosen from the keyboard in the modal and cancelled with Esc keeps the modal and puts focus back on the menu button", async () => {
  mockFetch((call) => jsonResponse({ canvas: canvas(call.url.split("/").pop()!) }));
  host = (await mountAsync(
    <MemoryRouter initialEntries={["/", "/canvas/cnv_a"]} initialIndex={1}>
      <Routes>
        <Route path="/" element={<p data-testid="home">home</p>} />
        <Route path="/canvas/:canvasId" element={<CanvasModal />} />
      </Routes>
      <ConfirmHost />
    </MemoryRouter>
  )).host;
  await settle();
  await act(async () => { trigger().dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === "Delete canvas…")!;
  item.focus();
  await act(async () => { item.click(); });
  expect(document.querySelector("[data-confirm-dialog]") !== null).toBe(true);
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  expect(document.querySelector("[data-confirm-dialog]") === null).toBe(true);
  expect(host!.querySelector('[data-testid="home"]') === null).toBe(true);
  expect(document.activeElement === trigger()).toBe(true);
});
