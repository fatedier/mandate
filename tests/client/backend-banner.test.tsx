import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { BackendBanner } from "@/shell/BackendBanner";
import { resetBackendStatus, setBackendStatus } from "@/shell/backend-status";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, settleUntil } from "../helpers/mount.js";

type TauriWindow = Window & {
  __TAURI_INTERNALS__?: unknown;
  __MANDATE_DESKTOP__?: { apiBaseUrl?: string };
};

afterEach(() => {
  // Unmount before the Tauri marker and the status the banner reads are reset under it.
  runCleanups();
  delete (window as TauriWindow).__TAURI_INTERNALS__;
  delete (window as TauriWindow).__MANDATE_DESKTOP__;
  window.sessionStorage.removeItem("mandate.desktop.apiBaseUrl");
  window.name = "";
  resetBackendStatus();
});

function render() {
  return mount(<BackendBanner />).host;
}
const banner = (el: HTMLElement) => el.querySelector('[data-slot="backend-banner"]');

const buttonNamed = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name);

test("in use: why and what to do, with Restart, Show log and Open the running one, which opens it in the browser", () => {
  (window as TauriWindow).__TAURI_INTERNALS__ = {};
  const opened: unknown[][] = [];
  const open = window.open;
  window.open = ((...args: unknown[]) => { opened.push(args); return null; }) as typeof window.open;
  onCleanup(() => { window.open = open; });
  const el = render();
  act(() => setBackendStatus({ state: "in_use", url: "http://127.0.0.1:4175" }));
  expect(banner(el)?.getAttribute("data-state")).toBe("in_use");
  expect(banner(el)?.textContent).toContain("Another Mandate server is using this data directory.");
  expect(banner(el)?.textContent).toContain("Quit it, then Restart.");
  expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Restart", "Show log", "Open the running one"]);
  act(() => buttonNamed(el, "Open the running one")!.click());
  expect(opened).toEqual([["http://127.0.0.1:4175", "_blank", "noopener"]]);
});

test("Restart while the other server still holds the directory comes back to why, not to Restarting…", async () => {
  (window as TauriWindow).__TAURI_INTERNALS__ = {
    invoke: async (command: string) => {
      if (command === "restart_backend") throw new Error("backend did not become ready after restart");
      if (command === "backend_status") return { state: "in_use", url: "http://127.0.0.1:4175" };
      return undefined;
    }
  };
  const el = render();
  act(() => setBackendStatus({ state: "in_use", url: "http://127.0.0.1:4175" }));
  await act(async () => { buttonNamed(el, "Restart")!.click(); });
  await settleUntil(() => banner(el)?.getAttribute("data-state") === "in_use" && buttonNamed(el, "Restart")?.disabled === false, "the in-use banner again");
});

test("Restart falls back to window.name and clears stale sessionStorage when sessionStorage.setItem throws", async () => {
  (window as TauriWindow).__MANDATE_DESKTOP__ = { apiBaseUrl: "http://127.0.0.1:54321" };
  (window as TauriWindow).__TAURI_INTERNALS__ = {
    invoke: async (command: string) => {
      if (command === "restart_backend") return "http://127.0.0.1:54322";
      return undefined;
    }
  };
  let staleValue: string | null = "http://127.0.0.1:54321";
  const origStorage = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      setItem() { throw new Error("QuotaExceededError"); },
      getItem() { return staleValue; },
      removeItem() { staleValue = null; }
    }
  });
  let reloaded = false;
  const origReload = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: () => { reloaded = true; }
  });
  onCleanup(() => {
    Object.defineProperty(window, "sessionStorage", { configurable: true, value: origStorage });
    Object.defineProperty(window.location, "reload", { configurable: true, value: origReload });
  });

  const el = render();
  act(() => setBackendStatus({ state: "stopped", attempts: 1, code: null }));
  await act(async () => { buttonNamed(el, "Restart")!.click(); });
  await settleUntil(() => reloaded, "reloaded via window.name fallback");
  expect(window.name).toBe("__mandate_api__:http://127.0.0.1:54322");
  expect(staleValue).toBeNull();
});
