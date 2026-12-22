import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";

afterEach(() => runCleanups());

/** Every element scrollIntoView was called on, and how. Restored from its
 *  captured descriptor after the test. */
function recordScrolls() {
  const calls: Array<{ el: Element; options: unknown }> = [];
  const saved = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true, writable: true,
    value(this: Element, options?: unknown) { calls.push({ el: this, options }); }
  });
  onCleanup(() => {
    if (saved) Object.defineProperty(Element.prototype, "scrollIntoView", saved);
    else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
  return calls;
}

test("a dialog's own onFocus still runs", async () => {
  recordScrolls();
  let seen = 0;
  await mountAsync(
    <Dialog open>
      <DialogContent aria-describedby={undefined} onFocus={() => { seen += 1; }}>
        <DialogTitle>Tall</DialogTitle>
        <input aria-label="first" />
        <button type="button">last</button>
      </DialogContent>
    </Dialog>
  );
  await settle();
  seen = 0;
  act(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "last")!.focus());
  expect(seen).toBe(1);
});
