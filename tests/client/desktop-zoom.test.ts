import { afterEach, describe, expect, test } from "bun:test";
import {
  createZoomController
} from "@/lib/desktop-zoom";

import { installDesktopZoomIfDesktop } from "@/shell/desktop-zoom-wiring";
import { useUIStore } from "@/store/ui";

test("the controller drops a same-direction request from another source within the window, keeps same-source repeats", () => {
  let now = 1000;
  let value = 1;
  const c = createZoomController({ get: () => value, set: (f) => { value = f; }, now: () => now, dedupeMs: 150 });
  c.step("in", "menu");
  expect(value).toBe(1.1);
  now += 20;
  c.step("in", "keyboard"); // the same keypress reported twice
  expect(value).toBe(1.1);
  now += 20;
  c.step("in", "keyboard"); // held key: same source, goes through
  expect(value).toBe(1.25);
  now += 20;
  c.step("out", "menu"); // different direction: not a duplicate
  expect(value).toBe(1.1);
  now += 200;
  c.step("in", "keyboard"); // outside the window
  expect(value).toBe(1.25);
});

// The shortcut's wiring into the document: the desktop app steps the store, a
// browser keeps its own zoom.
describe("wiring", () => {
  type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };

  afterEach(() => {
    delete (window as TauriWindow).__TAURI_INTERNALS__;
    useUIStore.setState({ interfaceZoom: 1 });
  });

  test("desktop: ⌘+ steps the store and is consumed; a key the menu owns is only a fallback and still steps when it arrives", () => {
    (window as TauriWindow).__TAURI_INTERNALS__ = {};
    // A throwaway document so the listener does not outlive the test.
    const doc = document.implementation.createHTMLDocument("zoom");
    installDesktopZoomIfDesktop(doc);
    const fire = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true, ...init });
      doc.dispatchEvent(event);
      return event;
    };
    expect(fire("+").defaultPrevented).toBe(true);
    expect(useUIStore.getState().interfaceZoom).toBe(1.1);
    fire("+");
    expect(useUIStore.getState().interfaceZoom).toBe(1.25);
    fire("-");
    expect(useUIStore.getState().interfaceZoom).toBe(1.1);
    fire("0");
    expect(useUIStore.getState().interfaceZoom).toBe(1);
    // Not a zoom key: untouched, not consumed.
    expect(fire("k").defaultPrevented).toBe(false);
    expect(useUIStore.getState().interfaceZoom).toBe(1);
  });
});
