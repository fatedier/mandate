import { afterEach, expect, test } from "bun:test";
import { applyTheme } from "@/lib/theme";
import { useUIStore } from "@/store/ui";

afterEach(() => {
  useUIStore.setState({ theme: "system" });
  localStorage.removeItem("mandate.ui");
  delete document.documentElement.dataset.theme;
});

/** A window whose dark-mode preference the test flips. */
function fakeWindow(dark: boolean) {
  let matches = dark;
  const listeners = new Set<() => void>();
  const mql = {
    get matches() { return matches; },
    addEventListener: (_: string, fn: () => void) => { listeners.add(fn); },
    removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn); }
  } as unknown as MediaQueryList;
  return {
    win: { matchMedia: () => mql } as unknown as Window,
    flip(next: boolean) { matches = next; for (const fn of listeners) fn(); },
    get listeners() { return listeners.size; }
  };
}

test("applyTheme stamps the resolved value and, for system, follows the OS until torn down", () => {
  const f = fakeWindow(true);
  const stop = applyTheme("system", document, f.win);
  expect(document.documentElement.dataset.theme).toBe("dark");
  f.flip(false);
  expect(document.documentElement.dataset.theme).toBe("light");
  stop();
  expect(f.listeners).toBe(0);
  f.flip(true);
  expect(document.documentElement.dataset.theme).toBe("light");
});

test("a window without matchMedia resolves system to light", () => {
  applyTheme("system", document, {} as Window);
  expect(document.documentElement.dataset.theme).toBe("light");
});
