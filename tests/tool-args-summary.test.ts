import { expect, test } from "bun:test";
import { summarizeArgs } from "../src/client/routes/window/chat/tool-args-summary.js";

test("a mixed array keeps JSON, because space-joining it cannot be read back", () => {
  const summary = summarizeArgs({ items: [1, { a: 2 }] });
  expect(summary).toContain("[");
});

test("the canvas fallback is used only when nothing else survives", () => {
  expect(summarizeArgs({ canvasId: "cnv_StUv56WxYzA" }, "Worker report")).toBe("Worker report");
  // It must not override a real summary.
  expect(summarizeArgs({ command: "bun run test" }, "Worker report")).toBe("bun run test");
});
