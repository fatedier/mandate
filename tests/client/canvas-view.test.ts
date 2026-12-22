import { expect, test } from "bun:test";
import { scaleZoom, stepZoom, wheelZoom } from "@/routes/canvas/canvas-view";

test("a slow pinch leaves 100% and a pinch that crosses 100% lands on it", () => {
  expect(scaleZoom(1, 1.01)).toBeCloseTo(1.01, 10);
  expect(scaleZoom(0.98, 1.05)).toBe(1);
  expect(scaleZoom(1.02, 0.95)).toBe(1);
  expect(scaleZoom(2.9, 1.2)).toBe(3);
  expect(scaleZoom(0.26, 0.5)).toBe(0.25);
  expect(scaleZoom(1.2, Number.NaN)).toBe(1.2);
});

test("a wheel notch is one ladder step and small deltas scale continuously", () => {
  expect(wheelZoom(1, 100)).toBe(0.9);
  expect(wheelZoom(1, -40)).toBe(1.1);
  expect(wheelZoom(1.2, -3)).toBeCloseTo(1.2 * Math.exp(0.03), 10);
});

test("a step always changes the percentage the reader sees, and ends exactly at the range's ends", () => {
  // 422px viewer, 1280px page: fit is 0.3296875, shown as 33%.
  expect(stepZoom(0.3296875, 1)).toBe(0.5);
  expect(stepZoom(0.3296875, -1)).toBe(0.25);
  expect(stepZoom(0.2505, -1)).toBe(0.25);
  expect(stepZoom(2.995, 1)).toBe(3);
});
