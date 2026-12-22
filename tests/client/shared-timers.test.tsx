import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { WorkingGlyph } from "@/routes/window/chat/WorkingIndicator";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  setSystemTime();
});

test("WorkingGlyph shares one 120ms interval across instances and contains layout inside its fixed box", async () => {
  const setSpy = spyOn(globalThis, "setInterval");
  const clearSpy = spyOn(globalThis, "clearInterval");
  try {
    const beforeSet = setSpy.mock.calls.length;
    const beforeClear = clearSpy.mock.calls.length;
    const { host, unmount } = await mountAsync(
      <>
        <WorkingGlyph />
        <WorkingGlyph />
      </>
    );
    expect(setSpy.mock.calls.length - beforeSet).toBe(1);
    expect(setSpy.mock.calls.at(-1)?.[1]).toBe(120);
    const glyphs = [...host.querySelectorAll<HTMLElement>('[data-slot="working-glyph"]')];
    expect(glyphs.length).toBe(2);
    expect(glyphs[0]!.className).toContain("size-3.5");
    expect(glyphs[0]!.className).toContain("[contain:strict]");
    unmount();
    expect(clearSpy.mock.calls.length - beforeClear).toBe(1);
  } finally {
    setSpy.mockRestore();
    clearSpy.mockRestore();
  }
});
