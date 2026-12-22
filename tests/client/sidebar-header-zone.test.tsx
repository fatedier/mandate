import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { Sidebar } from "@/shell/Sidebar";
import { useUIStore } from "@/store/ui";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;

afterEach(() => {
  // Unmount before the collapsed flag the sidebar reads is reset under it.
  runCleanups();
  act(() => useUIStore.setState({ sidebarCollapsed: false }));
});

function render() {
  view = mount(<Sidebar />, { path: "/activity" });
  return view.host;
}

function withTouchFullscreen(coarse: boolean, fullscreenEnabled: boolean, run: () => void) {
  const prevMatchMedia = window.matchMedia;
  const prevFullscreenDesc = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
  const prevFullscreenElDesc = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
  window.matchMedia = ((query: string) => ({
    matches: query === "(pointer: coarse)" ? coarse : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  Object.defineProperty(document, "fullscreenEnabled", {
    configurable: true,
    value: fullscreenEnabled
  });
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    value: null
  });
  try {
    run();
  } finally {
    window.matchMedia = prevMatchMedia;
    if (prevFullscreenDesc) {
      Object.defineProperty(document, "fullscreenEnabled", prevFullscreenDesc);
    } else {
      delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled;
    }
    if (prevFullscreenElDesc) {
      Object.defineProperty(document, "fullscreenElement", prevFullscreenElDesc);
    } else {
      delete (document as { fullscreenElement?: Element | null }).fullscreenElement;
    }
  }
}

test("touch browser collapsed Sidebar: Full screen sits in the footer above Settings rather than under Expand", () => {
  withTouchFullscreen(true, true, () => {
    act(() => useUIStore.setState({ sidebarCollapsed: true }));
    const el = render();
    const header = el.querySelector('[data-slot="sidebar-header"]')!;
    const footer = el.querySelector('[data-slot="sidebar-footer"]')!;

    expect(header.querySelector('[aria-label="Full screen"]') === null).toBe(true);
    const fsBtn = footer.querySelector('[aria-label="Full screen"]');
    const settingsBtn = footer.querySelector('[aria-label="Settings"]');
    expect(fsBtn === null).toBe(false);
    expect(settingsBtn === null).toBe(false);
    expect(Boolean(fsBtn!.compareDocumentPosition(settingsBtn!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });
});
