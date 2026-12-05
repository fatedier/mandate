import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { useSecondClock } from "@/hooks/useSecondClock";
import { WorkingGlyph } from "@/routes/window/chat/WorkingIndicator";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  setSystemTime();
});

function ClockProbe() {
  const now = useSecondClock();
  return <span data-slot="clock-probe">{now}</span>;
}

test("useSecondClock shares a single 1s interval across multiple consumers and cleans up on unmount", async () => {
  const setSpy = spyOn(globalThis, "setInterval");
  const clearSpy = spyOn(globalThis, "clearInterval");
  try {
    const beforeSet = setSpy.mock.calls.length;
    const beforeClear = clearSpy.mock.calls.length;
    const { rerender, unmount } = await mountAsync(
      <>
        <ClockProbe />
        <ClockProbe />
        <ClockProbe />
      </>
    );
    expect(setSpy.mock.calls.length - beforeSet).toBe(1);
    expect(setSpy.mock.calls.at(-1)?.[1]).toBe(1000);

    // Removing two keeps the shared interval alive.
    rerender(<ClockProbe />);
    expect(clearSpy.mock.calls.length - beforeClear).toBe(0);

    // Removing the last consumer clears the shared interval.
    unmount();
    expect(clearSpy.mock.calls.length - beforeClear).toBe(1);
  } finally {
    setSpy.mockRestore();
    clearSpy.mockRestore();
  }
});

test("useSecondClock commits the fresh timestamp on first remount after an idle period", async () => {
  const t1 = Date.parse("2026-12-01T10:00:00.000Z");
  const t2 = t1 + 3_600_000;
  setSystemTime(new Date(t1));
  const first = await mountAsync(<ClockProbe />);
  expect(Number(first.host.querySelector('[data-slot="clock-probe"]')?.textContent)).toBe(t1);
  first.unmount();

  setSystemTime(new Date(t2));
  const seen: number[] = [];
  function RecordingProbe() {
    const now = useSecondClock();
    seen.push(now);
    return <span data-slot="clock-probe">{now}</span>;
  }
  const second = await mountAsync(<RecordingProbe />);
  expect(seen[0]).toBe(t2);
  expect(Number(second.host.querySelector('[data-slot="clock-probe"]')?.textContent)).toBe(t2);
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
