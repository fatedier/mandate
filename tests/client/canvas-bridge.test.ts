import { expect, test } from "bun:test";
import { readCanvasFrameMessage } from "@/routes/canvas/canvas-bridge";

test("frame messages are read only for this canvas and only when well formed", () => {
  expect(readCanvasFrameMessage({ type: "mandate.canvas.scroll", canvasId: "a", y: 120, height: 4000 }, "a")).toEqual({ type: "scroll", y: 120, height: 4000 });
  expect(readCanvasFrameMessage({ type: "mandate.canvas.scroll", canvasId: "b", y: 120, height: 4000 }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.scroll", canvasId: "a", y: "1", height: 4000 }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.zoom", canvasId: "a", wheel: -100, x: 10, y: 20 }, "a")).toEqual({ type: "zoom", wheel: -100, scale: null, x: 10, y: 20, scrollY: null, height: null });
  expect(readCanvasFrameMessage({ type: "mandate.canvas.zoom", canvasId: "a", scale: 1.05, x: 10, y: 20 }, "a")).toEqual({ type: "zoom", wheel: null, scale: 1.05, x: 10, y: 20, scrollY: null, height: null });
  expect(readCanvasFrameMessage({ type: "mandate.canvas.zoom", canvasId: "a", wheel: -100, scale: 1.05, x: 10, y: 20 }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.zoom", canvasId: "a", scale: 0, x: 10, y: 20 }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.key", canvasId: "a", key: "Escape" }, "a")).toEqual({ type: "key", key: "Escape", metaKey: false, ctrlKey: false, shiftKey: false });
  expect(readCanvasFrameMessage({ type: "mandate.canvas.height", canvasId: "a", value: 900 }, "a")).toBeNull();
  expect(readCanvasFrameMessage(null, "a")).toBeNull();
});

// ---- A report's pictures open large (the viewer pages through them) ----

test("a picture message is read when well formed: its index among at most 200, captions cut at 200 characters", async () => {
  const pictures = [{ src: "https://x/a.png", caption: "a" }, { src: "https://x/b.png", caption: "" }];
  expect(readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "a", index: 1, pictures }, "a")).toEqual({ type: "picture", index: 1, pictures });
  expect(readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "b", index: 0, pictures }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "a", index: 2, pictures }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "a", index: 0, pictures: "x" }, "a")).toBeNull();
  expect(readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "a", index: 0, pictures: [{ src: 3, caption: "" }] }, "a")).toBeNull();
  const many = Array.from({ length: 250 }, (_, i) => ({ src: `https://x/${i}.png`, caption: "c".repeat(300) }));
  const read = readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "a", index: 5, pictures: many }, "a") as { pictures: Array<{ caption: string }> };
  expect([read.pictures.length, read.pictures[0]!.caption.length]).toEqual([200, 200]);
  expect(readCanvasFrameMessage({ type: "mandate.canvas.picture", canvasId: "a", index: 220, pictures: many }, "a")).toBeNull();
});
