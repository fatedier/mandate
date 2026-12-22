import { expect, test } from "bun:test";
import {
  DESIGN_ZOOM_MAX, designWheelZoom, noteSize
} from "@/routes/canvas/design-camera";
import type { DesignNote } from "@shared/api-contracts";

const note = (id: string, kind: "title1" | "sticky", x: number, y: number, extra: Partial<DesignNote> = {}): DesignNote =>
  ({ id, kind, x, y, text: "Row title", page: "main", w: null, maxW: null, maxH: null, size: null, bold: false, italic: false, color: null, fill: null, ...extra });

test("a title whose maxW is not positive is estimated as one without it, as it renders", () => {
  expect(noteSize(note("t", "title1", 0, 0, { text: "Checkout", maxW: 0 })).w).toBeCloseTo(8 * 40, 6);
  expect(noteSize(note("t", "title1", 0, 0, { text: "Checkout", maxW: -5 })).w).toBeCloseTo(8 * 40, 6);
});

test("a mouse notch steps the zoom ladder, as in a report; a trackpad's small deltas scale smoothly", () => {
  expect(designWheelZoom(0.5, -100)).toBe(0.67);
  expect(designWheelZoom(0.5, 100)).toBe(0.33);
  expect(designWheelZoom(0.5, -40)).toBe(0.67);
  expect(designWheelZoom(0.5, -10)).toBeCloseTo(0.5 * Math.exp(0.1), 6);
  expect(designWheelZoom(4, -100)).toBe(DESIGN_ZOOM_MAX);
});
