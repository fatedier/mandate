import { afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { CanvasHtmlView } from "@/routes/canvas/CanvasHtmlView";
import { anchorAt, resolveCanvasView, scrollForAnchor, type CanvasView, type ResolvedCanvasView } from "@/routes/canvas/canvas-view";
import { useUIStore } from "@/store/ui";
import type { CanvasDocumentDto } from "@shared/api-contracts";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, type Mounted } from "../helpers/mount.js";

let mounted: Mounted | null = null;
// Unmount before the theme the view reads is reset under it.
afterEach(() => { runCleanups(); useUIStore.setState({ theme: "system" }); });

const CANVAS: CanvasDocumentDto = {
  id: "cnv_1", title: "Cache policy", kind: "report", html: "<title>Cache policy</title><h1>Hi</h1>", contentRevision: 1,
  scope: "worker", scopeId: "f1", projectId: "p1", projectName: "P", projectSlug: "p",
  workerId: "f1", workerName: "F", workerSlug: "f", threadId: "t1",
  createdAt: "2026-09-28T09:00:00.000Z", updatedAt: "2026-09-28T09:00:00.000Z"
};

async function render(view: CanvasView, resolved: ResolvedCanvasView, onViewChange: (view: CanvasView) => void = () => {}) {
  mounted = await mountAsync(<CanvasHtmlView canvas={CANVAS} view={view} resolved={resolved} onViewChange={onViewChange} />);
  return mounted.host.querySelector("iframe")!;
}

function postFromFrame(frame: HTMLIFrameElement, data: Record<string, unknown>) {
  // happy-dom's MessageEvent accepts its own window as the source; bun's does not.
  window.dispatchEvent(new window.MessageEvent("message", { data, source: frame.contentWindow as Window }));
}

async function renderControlled(view: CanvasView, resolved: ResolvedCanvasView) {
  const frame = await render(view, resolved);
  // happy-dom does no layout: give the viewer box the size a phone would.
  const box = frame.parentElement!.parentElement!;
  Object.defineProperty(box, "clientWidth", { configurable: true, value: 390 });
  Object.defineProperty(box, "clientHeight", { configurable: true, value: 780 });
  const posted: unknown[] = [];
  (frame.contentWindow as Window).postMessage = ((message: unknown) => { posted.push(message); }) as Window["postMessage"];
  // The page reports where it is: 500px down a 3000px page.
  await act(async () => { postFromFrame(frame, { type: "mandate.canvas.scroll", canvasId: "cnv_1", y: 500, height: 3000 }); });
  const rerender = async (nextView: CanvasView, nextResolved: ResolvedCanvasView) => {
    mounted!.rerender(<CanvasHtmlView canvas={CANVAS} view={nextView} resolved={nextResolved} onViewChange={() => {}} />);
  };
  const scrolls = () => posted.filter((m) => (m as { type?: string }).type === "mandate.canvas.scrollTo");
  return { frame, posted, rerender, scrolls };
}

function Harness() {
  const [view, setView] = useState<CanvasView>({ desktop: null, zoom: null });
  const resolved = resolveCanvasView(view, { declaredWidth: null, viewerWidth: 390 });
  return <CanvasHtmlView canvas={CANVAS} view={view} resolved={resolved} onViewChange={setView} />;
}

test("pressing the viewer's own scrollbar lets a kept place go", async () => {
  const { frame, rerender, scrolls, posted } = await renderControlled({ desktop: null, zoom: null }, { desktop: true, zoom: 0.5, fit: true, layoutWidth: 1280 });
  await rerender({ desktop: null, zoom: 1 }, { desktop: true, zoom: 1, fit: false, layoutWidth: 1280 });
  expect(scrolls().length).toBe(1);
  posted.length = 0;
  const box = frame.parentElement!.parentElement!;
  await act(async () => { box.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true })); });
  await act(async () => { postFromFrame(frame, { type: "mandate.canvas.scroll", canvasId: "cnv_1", y: 900, height: 3000 }); });
  expect(scrolls()).toStrictEqual([]);
});

let setHarnessView: (view: CanvasView) => void = () => {};
function ExposedHarness() {
  const [view, setView] = useState<CanvasView>({ desktop: null, zoom: null });
  setHarnessView = setView;
  const resolved = resolveCanvasView(view, { declaredWidth: null, viewerWidth: 390 });
  return <CanvasHtmlView canvas={CANVAS} view={view} resolved={resolved} onViewChange={setView} />;
}

test("zoom steps delivered before a re-render add up", async () => {
  const { host } = await mountAsync(<Harness />);
  const frame = host.querySelector("iframe")!;
  await act(async () => {
    postFromFrame(frame, { type: "mandate.canvas.zoom", canvasId: "cnv_1", wheel: -100, x: 100, y: 200 });
    postFromFrame(frame, { type: "mandate.canvas.zoom", canvasId: "cnv_1", wheel: -100, x: 100, y: 200 });
  });
  expect(frame.style.transform).toBe("scale(1.25)");
});

async function exposed() {
  const { host } = await mountAsync(<ExposedHarness />);
  const frame = host.querySelector("iframe")!;
  const box = frame.parentElement!.parentElement!;
  Object.defineProperty(box, "clientWidth", { configurable: true, value: 390 });
  Object.defineProperty(box, "clientHeight", { configurable: true, value: 780 });
  const posted: Array<{ type?: string; y?: number }> = [];
  (frame.contentWindow as Window).postMessage = ((message: { type?: string; y?: number }) => { posted.push(message); }) as Window["postMessage"];
  const lastScrollTo = () => posted.filter((m) => m.type === "mandate.canvas.scrollTo").at(-1)!.y!;
  return { frame, lastScrollTo };
}

test("the centre follows the scroll the viewer just asked for, before the page reports it", async () => {
  const { frame, lastScrollTo } = await exposed();
  await act(async () => { postFromFrame(frame, { type: "mandate.canvas.scroll", canvasId: "cnv_1", y: 1000, height: 4000 }); });
  await act(async () => { postFromFrame(frame, { type: "mandate.canvas.zoom", canvasId: "cnv_1", wheel: -100, x: 300, y: 600, scrollY: 1000, height: 4000 }); });
  const afterPinch = lastScrollTo();
  // No scroll report yet; a menu zoom.
  await act(async () => { setHarnessView({ desktop: null, zoom: 1.25 }); });
  const expected = scrollForAnchor(
    anchorAt({ ox: 195, oy: 390, scrollLeft: 0, scrollTop: afterPinch, zoom: 1.1, layoutWidth: 390 / 1.1, pageHeight: 4000 }),
    { zoom: 1.25, layoutWidth: 390 / 1.25, pageHeight: 4000 }
  ).scrollTop;
  expect(lastScrollTo()).toBeCloseTo(expected, 6);
});
