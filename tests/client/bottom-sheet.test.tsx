import { afterEach, expect, jest, test } from "bun:test";
import { act, type ReactNode } from "react";
import { BottomSheet, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { runCleanups } from "../helpers/cleanup.js";
import { fakeClock } from "../helpers/fake-clock.js";
import { mount, settleUntil, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;
afterEach(() => {
  // Unmount before the body is cleared under the sheet.
  runCleanups();
  view = null;
  // The sheet portals into document.body, outside its host.
  document.body.innerHTML = "";
});

/** The first call in a test mounts; later ones render into the same root. */
function show(node: ReactNode) {
  if (view) view.rerender(node);
  else view = mount(node);
}

function render(open: boolean, opts: { headerButton?: boolean } = {}) {
  show(
    <BottomSheet
      open={open}
      onOpenChange={() => {}}
      header={<><BottomSheetTitle>Ran 3 commands</BottomSheetTitle>{opts.headerButton !== false && <button type="button">Close</button>}</>}
    >
      <p>What the calls returned</p>
      <button type="button" data-testid="row">A call below the fold</button>
    </BottomSheet>
  );
}

const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
// vaul cycles on a tap after a short wait (120 ms), to tell a tap from a
// double tap: a test that taps runs on the fake clock (fakeClock before render).
const tapHandle = () => act(() => {
  document.querySelector<HTMLElement>("[data-vaul-handle]")!.click();
  jest.advanceTimersByTime(200);
});

test("a sheet left pulled up opens at half again next time", async () => {
  render(true);
  await settleUntil(() => document.querySelector("[data-vaul-handle]") !== null, "bottom sheet mounted");
  fakeClock();
  tapHandle();
  expect(sheet()?.getAttribute("data-expanded")).toBe("true");
  render(false);
  render(true);
  expect(sheet()?.getAttribute("data-expanded")).toBe("false");
});
