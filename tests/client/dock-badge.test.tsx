import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { badgeValue } from "@/lib/dock-badge";
import { DockBadge } from "@/shell/DockBadge";
import { useThreadStatusStore } from "@/store/thread-status";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };

afterEach(() => {
  // Unmount before the stores the badge reads are reset under it.
  runCleanups();
  act(() => useThreadStatusStore.getState().replace({ threads: [], waiting: [] }));
  delete (window as TauriWindow).__TAURI_INTERNALS__;
});

function render(set: (count: number | undefined) => void) {
  mount(<DockBadge set={set} />);
}

test("badgeValue: positive counts pass through, zero and junk clear the badge", () => {
  expect(badgeValue(3)).toBe(3);
  expect(badgeValue(2.7)).toBe(2);
  expect(badgeValue(0)).toBe(undefined);
  expect(badgeValue(-1)).toBe(undefined);
  expect(badgeValue(Number.NaN)).toBe(undefined);
});

test("browser: never touches the badge", () => {
  const calls: Array<number | undefined> = [];
  render((c) => { calls.push(c); });
  expect(calls).toStrictEqual([]);
});
