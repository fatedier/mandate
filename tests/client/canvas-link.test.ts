import { expect, test } from "bun:test";
import { canvasPathOf } from "@/lib/canvas-link";

test("an address that is not one is no page to compare with", () => {
  expect(canvasPathOf("/canvas/cnv_1", "")).toBeNull();
  expect(canvasPathOf("http://localhost:4175/canvas/cnv_1", "not an address")).toBeNull();
});
