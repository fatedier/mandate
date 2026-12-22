import { expect, test } from "bun:test";
import { sessionLabel, terminalHref, windowHref } from "@/lib/terminals-model";
test("a terminal's address carries its pid and round-trips a pane id", () => {
  const href = terminalHref("%12", 4242);
  expect(href).toBe("/terminals/pane/%2512?pid=4242");
  expect(decodeURIComponent(href.split("/")[3]!.split("?")[0]!)).toBe("%12");
  expect(windowHref("@3")).toBe("/terminals/window/%403");
});

test("sessionLabel shows only the project name for managed sessions and omits duplicate window counts", () => {
  expect(sessionLabel({
    name: "md-app",
    ownership: "managed",
    projectId: "p1",
    projectName: "app",
    windows: [{ windowId: "@1", index: 0, name: "main", active: true, panes: [] }]
  })).toBe("app");
  expect(sessionLabel({
    name: "work",
    ownership: "unmanaged",
    projectId: null,
    projectName: null,
    windows: [
      { windowId: "@1", index: 0, name: "a", active: true, panes: [] },
      { windowId: "@2", index: 1, name: "b", active: false, panes: [] }
    ]
  })).toBeNull();
});
