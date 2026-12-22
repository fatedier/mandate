import { expect, test } from "bun:test";
import { getSidePanelWidth } from "../../src/client/lib/pane-layout";

test("both panes stay usable when the viewport or sidebar changes", () => {
  expect(getSidePanelWidth(1000, 0.95)).toBe(680);
  expect(getSidePanelWidth(1000, 0.05)).toBe(320);
  expect(getSidePanelWidth(548, 0.8)).toBe(274);
});
