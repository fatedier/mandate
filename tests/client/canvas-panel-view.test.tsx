import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { CanvasView } from "@/routes/canvas/CanvasPage";
import { ConfirmHost } from "@/components/ConfirmDialog";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
// A canvas in a right panel's tab: one bar under the tab row with its title,
// its kind and when it was updated, and the canvas menu, which closes the
// tab. The tab has the ✕; the bar has none.

const report = {
  id: "cnv_Uy6tRe5wQa3", title: "Cache expiry investigation", kind: "report", html: "<p>ok</p>", contentRevision: 1,
  scope: "worker", scopeId: "wkr_1", projectId: "proj_1", projectName: "project-1", projectSlug: "md-project-1",
  workerId: "wkr_1", workerName: "Evict hook", workerSlug: "evicthook", threadId: "thread_1",
  createdAt: "2026-10-28T08:00:00.000Z", updatedAt: "2026-10-28T09:16:00.000Z"
};

let pathname = "";
function Where() {
  const location = useLocation();
  pathname = location.pathname;
  return null;
}

async function render(props: { onClose?: () => void; openWorker?: (workerId: string) => boolean }, answer: () => Response = () => Response.json({ canvas: report })) {
  const requests: Array<{ method: string; url: string }> = [];
  mockFetch((call) => {
    requests.push({ method: call.method, url: call.url });
    return call.method === "DELETE" ? Response.json({ ok: true }) : answer();
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/threads/thr_a"]}>
      <Routes><Route path="*" element={<CanvasView canvasId={report.id} presentation="panel" {...props} />} /></Routes>
      <Where />
      <ConfirmHost />
    </MemoryRouter>
  );
  await settle();
  return { host, requests };
}

const pointerDown = (el: Element) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === name);

test("deleting the canvas in a panel tab closes the tab", async () => {
  const closed: string[] = [];
  const { host, requests } = await render({ onClose: () => closed.push("closed") });
  await act(async () => { pointerDown(host.querySelector('[data-slot="canvas-tab-bar"] button[aria-label="Canvas menu"]')!); });
  await act(async () => { item("Delete canvas…")!.click(); });
  await act(async () => { [...document.querySelector('[role="dialog"]')!.querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click(); });
  await settle();
  expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
  expect(closed).toStrictEqual(["closed"]);
  expect(pathname).toBe("/threads/thr_a");
});
