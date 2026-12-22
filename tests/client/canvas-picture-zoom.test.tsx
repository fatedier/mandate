import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { useState } from "react";
import { CanvasHtmlView } from "@/routes/canvas/CanvasHtmlView";
import { useCanvasPictures } from "@/routes/canvas/canvas-pictures";
import { canvasAssetsUrl } from "@/routes/canvas/canvas-srcdoc";
import type { CanvasDocumentDto } from "@shared/api-contracts";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync } from "../helpers/mount.js";

// A picture pressed in a report opens over the page in the picture viewer,
// paging through the report's pictures; only pictures from the report's own
// folder (or in it as data) open.

afterEach(() => { runCleanups(); });

const CANVAS: CanvasDocumentDto = {
  id: "cnv_1", title: "Atlas checkout screenshots", kind: "report", html: "<h1>Hi</h1>", contentRevision: 1,
  scope: "worker", scopeId: "f1", projectId: "p1", projectName: "P", projectSlug: "p",
  workerId: "f1", workerName: "F", workerSlug: "f", threadId: "t1",
  createdAt: "2026-11-05T09:00:00.000Z", updatedAt: "2026-11-05T09:00:00.000Z"
};
const VIEW = { desktop: null, zoom: null };
const RESOLVED = { desktop: false, zoom: 1, fit: true, layoutWidth: 390 };

/** As CanvasView draws a report: the frame keyed by its revision (a
 *  republish remounts it), the pictures' viewer outside it. */
function Report({ revision, pictures = true }: { revision: number; pictures?: boolean }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const { onPictures, viewer } = useCanvasPictures(CANVAS.id, () => box?.querySelector("iframe") ?? null);
  return (
    <div ref={setBox}>
      <CanvasHtmlView key={revision} canvas={{ ...CANVAS, html: `<h1>Revision ${revision}</h1>` }} view={VIEW} resolved={RESOLVED} onViewChange={() => {}} {...(pictures ? { onPictures } : {})} />
      {viewer}
    </div>
  );
}

let mounted: Awaited<ReturnType<typeof mountAsync>> | null = null;
async function render(pictures?: boolean) {
  mounted = await mountAsync(<Report revision={1} pictures={pictures} />);
  return mounted.host.querySelector("iframe")!;
}
const post = (frame: HTMLIFrameElement, data: Record<string, unknown>) => act(() => {
  window.dispatchEvent(new window.MessageEvent("message", { data, source: frame.contentWindow as Window }));
});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const shown = () => dialog()?.querySelector("img")?.getAttribute("src") ?? null;
const counter = () => document.querySelector('[data-slot="lightbox-count"]')?.textContent ?? null;
const assets = (name: string) => new URL(name, canvasAssetsUrl("cnv_1")).href;

test("a picture pressed opens over the page; ‹ › page through the report's pictures and stop at the ends", async () => {
  const frame = await render();
  const pictures = [
    { src: assets("shots/a.png"), caption: "a Opened and saved" },
    { src: assets("shots/b.png"), caption: "" },
    { src: "data:image/png;base64,AAAA", caption: "c Invalid input blocked" }
  ];
  await post(frame, { type: "mandate.canvas.picture", canvasId: "cnv_1", index: 1, pictures });
  expect([shown(), counter()]).toEqual([assets("shots/b.png"), "2 / 3"]);
  act(() => { document.querySelector<HTMLButtonElement>('button[aria-label="Next picture"]')!.click(); });
  expect([shown(), counter()]).toEqual(["data:image/png;base64,AAAA", "3 / 3 · c Invalid input blocked"]);
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Next picture"]')!.disabled).toBe(true);
  act(() => { document.querySelector<HTMLButtonElement>('button[aria-label="Previous picture"]')!.click(); });
  act(() => { document.querySelector<HTMLButtonElement>('button[aria-label="Previous picture"]')!.click(); });
  expect(counter()).toBe("1 / 3 · a Opened and saved");
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Previous picture"]')!.disabled).toBe(true);
  act(() => { document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!.click(); });
  expect(dialog() === null).toBe(true);
  // The keys scroll the report again: it has the focus back (Radix gives it
  // a tick after the close).
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(document.activeElement === frame).toBe(true);
});
