import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ToolRun } from "@/routes/window/chat/ToolRun";
import { createToolRunScrollCache, ToolRunScrollCacheContext } from "@/routes/window/chat/tool-run-scroll-context";
import type { ToolRunRow } from "@/routes/window/chat/tool-run-summary";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, settleUntil } from "../helpers/mount.js";

// A long run renders every call inside a bounded internal scroll container
// (defaulting to the latest calls at the bottom), without an "earlier calls"
// truncation button. Opening a single call's details never jumps the outer
// chat transcript. The red count of failures opens only those.

afterEach(() => {
  runCleanups();
  // The phone's sheet portals into document.body.
  document.body.innerHTML = "";
});

const START = "2026-08-02T10:04:00.000Z";
const step = (n: number, failed = false): ToolRunRow => ({
  call: { toolCallId: `c${n}`, toolName: "bash", args: { command: `step-${n}`, description: `Step ${n}` } },
  result: failed ? { error: "exit 1", isError: true, createdAt: START } : { result: `c${n} output`, createdAt: START },
  isRunning: false,
  startedAt: START
});
const run = (count: number, failures: readonly number[] = []) => Array.from({ length: count }, (_, i) => step(i + 1, failures.includes(i + 1)));

const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
/** The calls listed, by the step each names. */
const calls = (root: ParentNode) => [...root.querySelectorAll('[data-slot="tool-call"]')].map((el) => el.textContent?.match(/Step \d+/)?.[0] ?? "");
const earlier = (root: ParentNode) => root.querySelector<HTMLElement>('[data-slot="tool-run-earlier"]');
const scroller = (root: ParentNode) => root.querySelector<HTMLElement>('[data-slot="tool-run-scroll"]');
const line = (root: ParentNode) => root.querySelector<HTMLElement>('[data-slot="tool-run-line"]');
const failedCount = (root: ParentNode) => root.querySelector<HTMLElement>('[data-slot="tool-run-failed"]');
const steps = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Step ${from + i}`);

/** A run whose open marks the test holds, as the list does. */
function held(rows: ToolRunRow[]) {
  let marks = new Set<string>();
  const scrollCache = createToolRunScrollCache();
  const tree = (r: ToolRunRow[]) => (
    <ToolRunScrollCacheContext.Provider value={scrollCache}>
      <ToolRun
        rows={r}
        expandedIds={marks}
        onExpandedChange={(id, next) => {
          marks = new Set(marks);
          if (next) marks.add(id);
          else marks.delete(id);
          view.rerender(tree(current));
        }}
      />
    </ToolRunScrollCacheContext.Provider>
  );
  let current = rows;
  let generation = 0;
  const view = mount(tree(rows));
  return {
    host: view.host,
    marks: () => [...marks].sort(),
    grow: (r: ToolRunRow[]) => { current = r; view.rerender(tree(r)); },
    // The same run drawn as a new element, as a row whose key changed is.
    remount: () => { generation += 1; view.rerender(<div key={generation}>{tree(current)}</div>); }
  };
}

test("on a phone a long run opens full-height on all calls, preserves upward scroll when calls arrive, and failed-only opens at half height", async () => {
  onCleanup(fakePhoneWidth(390));
  const view = mount(<ToolRun rows={run(20, [2, 5, 18])} />);
  click(line(view.host));
  await settleUntil(() => document.querySelector('[data-slot="tool-sheet"]') !== null, "tool sheet mounted");
  const sheet = () => document.querySelector<HTMLElement>('[data-slot="tool-sheet"]')!;
  const body = () => sheet().querySelector<HTMLElement>('[data-slot="bottom-sheet-body"]')!;
  expect([calls(sheet()).length, earlier(sheet()) === null, sheet().getAttribute("data-expanded")]).toEqual([20, true, "true"]);

  // Simulate scrolling up to inspect earlier calls, then a new call arrives:
  // scrollTop must NOT be yanked back to the bottom.
  Object.defineProperty(body(), "scrollHeight", { configurable: true, value: 1100 });
  Object.defineProperty(body(), "clientHeight", { configurable: true, value: 760 });
  body().scrollTop = 104;
  act(() => { body().dispatchEvent(new window.Event("scroll")); });
  view.rerender(<ToolRun rows={run(21, [2, 5, 18])} />);
  expect(calls(sheet()).length).toBe(21);
  expect(body().scrollTop).toBe(104);

  // Entering a call's details resets scrollTop to 0; incoming row updates must
  // NOT reset detail scrollTop while reading; returning restores 104!
  click(sheet().querySelector('[data-slot="tool-call"]'));
  await settleUntil(() => sheet().querySelector('[data-slot="tool-details"]') !== null, "sheet tool details mounted");
  expect(sheet().querySelector('[data-slot="tool-details"]') !== null).toBe(true);
  expect(body().scrollTop).toBe(0);
  body().scrollTop = 250;
  view.rerender(<ToolRun rows={run(22, [2, 5, 18])} />);
  expect(body().scrollTop).toBe(250);
  click(sheet().querySelector('[aria-label="All calls in this run"]'));
  expect(body().scrollTop).toBe(104);

  click(document.querySelector('[role="dialog"] [aria-label="Close"]'));
  click(failedCount(view.host));
  expect(calls(sheet())).toEqual(["Step 2", "Step 5", "Step 18"]);
  expect(sheet().getAttribute("data-expanded")).toBe("false");
  // Failed-only list also preserves its scroll offset across detail navigation.
  body().scrollTop = 88;
  click(sheet().querySelector('[data-slot="tool-call"]'));
  expect(body().scrollTop).toBe(0);
  click(sheet().querySelector('[aria-label="All calls in this run"]'));
  expect(body().scrollTop).toBe(88);
});

const pending = (n: number): ToolRunRow => ({ ...step(n), result: null, isRunning: false });

test("a call whose details are open stays open as new calls arrive and earlier pending calls leave", async () => {
  const r = held([...run(12), ...Array.from({ length: 8 }, (_, i) => pending(13 + i))]);
  click(line(r.host));
  r.grow(run(12));
  const fifth = [...r.host.querySelectorAll<HTMLElement>('[data-slot="tool-call"]')].find((el) => el.textContent?.includes("Step 5"))!;
  click(fifth);
  await settleUntil(() => r.host.querySelector('[data-slot="tool-details"]') !== null, "tool details mounted");
  expect(r.host.querySelector('[data-slot="tool-details"]')?.textContent).toContain("c5 output");
  // A new call comes in: Step 5 and its open details stay open.
  r.grow(run(13));
  expect(calls(r.host)).toEqual(steps(1, 13));
  expect(r.host.querySelector('[data-slot="tool-details"]')?.textContent).toContain("c5 output");
});

test("remounting an already-open run (e.g. older history prepended) restores the reader's scroll position instead of jumping to bottom", () => {
  const r = held(run(20));
  click(line(r.host));
  const el = scroller(r.host)!;
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: 900 });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 340 });
  el.scrollTop = 72;
  act(() => { el.dispatchEvent(new window.Event("scroll")); });

  // Simulate older history joining the run's front and remounting the row.
  r.remount();
  const remounted = scroller(r.host)!;
  expect(remounted.scrollTop).toBe(72);

  // Closing clears the saved scroll position so reopening lands at bottom again.
  click(line(r.host));
  click(line(r.host));
  const reopened = scroller(r.host)!;
  expect(reopened.scrollTop).toBe(reopened.scrollHeight);
});

test("live bottom-follow resumes when a hidden pane becomes visible again", () => {
  const callbacks: Array<() => void> = [];
  const origRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb: () => void) { callbacks.push(cb); }
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver;
  try {
    let clientHeight = 340;
    let scrollHeight = 690;
    const view = mount(<ToolRun rows={run(20)} live />);
    click(line(view.host));
    const el = scroller(view.host)!;
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => scrollHeight });
    el.scrollTop = 350;
    act(() => { el.dispatchEvent(new window.Event("scroll")); });

    // Hide pane (display:none -> clientHeight 0), then new calls arrive.
    clientHeight = 0;
    scrollHeight = 1030;
    view.rerender(<ToolRun rows={run(30)} live />);
    expect(el.scrollTop).toBe(350);

    // Pane returns to visible -> ResizeObserver fires and resumes bottom-follow!
    clientHeight = 340;
    act(() => { for (const cb of callbacks) cb(); });
    expect(el.scrollTop).toBe(1030);
  } finally {
    globalThis.ResizeObserver = origRO;
  }
});
