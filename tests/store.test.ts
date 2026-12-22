import { expect, test } from "bun:test";
import { useUIStore } from "../src/client/store/ui.js";

test("ui store: setTheme updates theme", () => {
  useUIStore.getState().setTheme("light");
  expect(useUIStore.getState().theme).toBe("light");
  useUIStore.getState().setTheme("dark");
  expect(useUIStore.getState().theme).toBe("dark");
});

test("ui store: setSidebarCollapsed updates flag", () => {
  useUIStore.getState().setSidebarCollapsed(true);
  expect(useUIStore.getState().sidebarCollapsed).toBe(true);
  useUIStore.getState().setSidebarCollapsed(false);
  expect(useUIStore.getState().sidebarCollapsed).toBe(false);
});
