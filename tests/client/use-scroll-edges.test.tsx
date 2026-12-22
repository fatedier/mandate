import { expect, test } from "bun:test";
import { useScrollEdges } from "@/hooks/useScrollEdges";
import { mount } from "../helpers/mount.js";

// A focus inside a portal that belongs to the row's React tree (an open
// select's options) bubbles to the row's handler, though it is not in the
// row: its offsets are the popup's, not the row's, and must not scroll it.

function ChipRow({ active }: { active: string }) {
  const { ref, more, onFocus } = useScrollEdges<HTMLDivElement>(active);
  return (
    <div ref={ref} data-slot="chips" data-more={more === "none" ? undefined : more} onFocus={onFocus}>
      <button type="button" data-chip="first" aria-pressed={active === "first"}>First</button>
      <button type="button" data-chip="last" aria-pressed={active === "last"}>Last</button>
    </div>
  );
}

test("selecting an aria-pressed chip past the right edge scrolls it clear of the fade and updates data-more", () => {
  const { host, rerender } = mount(<ChipRow active="first" />);
  const row = host.querySelector<HTMLElement>('[data-slot="chips"]')!;
  const first = host.querySelector<HTMLElement>('[data-chip="first"]')!;
  const last = host.querySelector<HTMLElement>('[data-chip="last"]')!;
  let left = 0;
  Object.defineProperty(row, "clientWidth", { configurable: true, get: () => 200 });
  Object.defineProperty(row, "scrollWidth", { configurable: true, get: () => 400 });
  Object.defineProperty(row, "scrollLeft", { configurable: true, get: () => left, set: (x: number) => { left = x; } });
  Object.defineProperty(first, "offsetLeft", { configurable: true, get: () => 0 });
  Object.defineProperty(first, "offsetWidth", { configurable: true, get: () => 80 });
  Object.defineProperty(last, "offsetLeft", { configurable: true, get: () => 300 });
  Object.defineProperty(last, "offsetWidth", { configurable: true, get: () => 100 });

  rerender(<ChipRow active="last" />);
  expect(left).toBe(200);
  expect(row.getAttribute("data-more")).toBe("left");
});
