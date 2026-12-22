import { afterEach, expect, test } from "bun:test";
import { TitlebarStrip } from "@/shell/TitlebarStrip";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };

/** Height of the desktop shell's title strip, the band the macOS traffic
 *  lights live in: 28px, the height of a standard macOS title bar. */
const TITLEBAR_STRIP_HEIGHT = 28;

afterEach(() => {
  // Unmount before the desktop-shell flag the strip reads is removed under it.
  runCleanups();
  delete (window as TauriWindow).__TAURI_INTERNALS__;
});

function render() {
  return mount(<TitlebarStrip className="bg-panel" />).host;
}

test("desktop shell: a draggable, decorative strip of the documented height", () => {
  (window as TauriWindow).__TAURI_INTERNALS__ = {};
  const el = render();
  const strip = el.querySelector('[data-slot="titlebar-strip"]')!;
  expect(strip === null).toBe(false);
  expect(strip.hasAttribute("data-tauri-drag-region")).toBe(true);
  expect(strip.getAttribute("aria-hidden")).toBe("true");
  expect(strip.className).toContain(`h-[${TITLEBAR_STRIP_HEIGHT}px]`);
  expect(strip.className).toContain("bg-panel");
});
