import { expect, test } from "bun:test";
import { useRef } from "react";
import { useSlideOnReorder } from "@/hooks/useSlideOnReorder";
import { onCleanup } from "../helpers/cleanup.js";
import { recordAnimations, reducedMotion } from "../helpers/motion.js";
import { mount } from "../helpers/mount.js";

// The sidebar's threads slide to their new place when their order changes:
// played from where each was to where it is, only when the list changes.

function List({ ids }: { ids: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useSlideOnReorder(ref);
  return <div ref={ref} className="relative">{ids.map((id) => <a key={id} data-slide-key={id}>{id}</a>)}</div>;
}
/** happy-dom lays nothing out: each row is 30px under the one before. */
function rowsStacked() {
  const proto = window.HTMLElement.prototype;
  const own = Object.getOwnPropertyDescriptor(proto, "offsetTop");
  Object.defineProperty(proto, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) { return this.dataset.slideKey ? Array.prototype.indexOf.call(this.parentElement!.children, this) * 30 : 0; }
  });
  onCleanup(() => { if (own) Object.defineProperty(proto, "offsetTop", own); else delete (proto as unknown as { offsetTop?: unknown }).offsetTop; });
}
test("asked for less motion, rows are just in their new place", () => {
  rowsStacked();
  reducedMotion();
  const started = recordAnimations();
  const { rerender } = mount(<List ids={["Release notes", "Cache metrics"]} />);
  rerender(<List ids={["Cache metrics", "Release notes"]} />);
  expect(started).toStrictEqual([]);
});
