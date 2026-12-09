import { expect, test } from "bun:test";
import { act } from "react";
import { useTranscriptViewport } from "@/routes/window/chat/useTranscriptViewport";
import { mount } from "../helpers/mount.js";

function View({ threadId, sentAt }: { threadId: string; sentAt: string | null }) {
  const { scrollRef, onScroll, onWheel, showLatest } = useTranscriptViewport({
    threadId, itemCount: 1, hasMoreOlder: false, loadOlder: async () => {}, followPaused: false, sentAt, growthKey: ""
  });
  return (
    <div ref={scrollRef} data-slot="scroller" onScroll={onScroll} onWheel={onWheel}>
      <div data-slot="transcript-column"><div /></div>
      {showLatest && <button type="button">latest</button>}
    </div>
  );
}

// A send of the reader's own takes them to the end, from wherever they were
// reading; nothing else this page sent does: a message settling into the
// transcript, or an older one still on its way.
test("only a new send takes a reader who scrolled up to the end", () => {
  const { host, rerender } = mount(<View threadId="thr_a" sentAt={null} />);
  const scroller = host.querySelector<HTMLElement>('[data-slot="scroller"]')!;
  // The test DOM has no layout: 2000px of content in a 500px view.
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 500 });
  const readUp = () => act(() => {
    scroller.scrollTop = 400;
    scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -300, bubbles: true }));
    scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
  });
  const where = () => ({ top: scroller.scrollTop, latest: host.querySelector("button") !== null });
  readUp();
  expect(where()).toEqual({ top: 400, latest: true });
  rerender(<View threadId="thr_a" sentAt="2026-10-19T10:00:00.000Z" />);
  expect(where()).toEqual({ top: 2000, latest: false });
  // Read up again; the message settles (none on its way), then an older one is the newest left.
  readUp();
  rerender(<View threadId="thr_a" sentAt={null} />);
  rerender(<View threadId="thr_a" sentAt="2026-10-19T09:00:00.000Z" />);
  expect(where()).toEqual({ top: 400, latest: true });
  rerender(<View threadId="thr_a" sentAt="2026-10-19T10:05:00.000Z" />);
  expect(where()).toEqual({ top: 2000, latest: false });
});

test("revealExpanded scrolls targets inside the scroller into view and ignores portaled targets outside it", () => {
  function RevealView() {
    const { scrollRef, onScroll, onWheel, revealExpanded } = useTranscriptViewport({
      threadId: "thr_b", itemCount: 1, hasMoreOlder: false, loadOlder: async () => {}, followPaused: false, sentAt: null, growthKey: ""
    });
    return (
      <div>
        <div ref={scrollRef} data-slot="scroller" onScroll={onScroll} onWheel={onWheel}>
          <div data-slot="transcript-column">
            <button type="button" data-slot="inside-target" onClick={(e) => revealExpanded(e.currentTarget)}>inside</button>
          </div>
        </div>
        <button type="button" data-slot="portal-target" onClick={(e) => revealExpanded(e.currentTarget)}>outside</button>
      </div>
    );
  }
  const { host } = mount(<RevealView />);
  const scroller = host.querySelector<HTMLElement>('[data-slot="scroller"]')!;
  const inside = host.querySelector<HTMLButtonElement>('[data-slot="inside-target"]')!;
  const outside = host.querySelector<HTMLButtonElement>('[data-slot="portal-target"]')!;
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 500 });
  const rect = (top: number, bottom: number) => ({
    top, bottom, height: bottom - top, left: 0, right: 400, width: 400, x: 0, y: top, toJSON: () => ({})
  });
  scroller.getBoundingClientRect = () => rect(0, 500);
  inside.getBoundingClientRect = () => rect(420, 620);
  outside.getBoundingClientRect = () => rect(420, 620);

  act(() => {
    scroller.scrollTop = 400;
    scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -300, bubbles: true }));
    scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
  });

  // Portaled target outside the scroller must never move the underlying conversation.
  act(() => { outside.click(); });
  expect(scroller.scrollTop).toBe(400);

  // Target inside the scroller extending 120px past the bottom scrolls down by 120 + 12px margin.
  act(() => { inside.click(); });
  expect(scroller.scrollTop).toBe(532);
});

test("revealExpanded cancels immediately when the reader scrolls via keyboard or scrollbar during open animation", () => {
  const frames: FrameRequestCallback[] = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    frames.push(cb);
    return frames.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  try {
    function AnimatedRevealView() {
      const { scrollRef, onScroll, onWheel, revealExpanded } = useTranscriptViewport({
        threadId: "thr_c", itemCount: 1, hasMoreOlder: false, loadOlder: async () => {}, followPaused: false, sentAt: null, growthKey: ""
      });
      return (
        <div ref={scrollRef} data-slot="scroller" onScroll={onScroll} onWheel={onWheel}>
          <div data-slot="transcript-column">
            <div data-slot="animated-run">
              <button type="button" data-slot="open-btn" onClick={(e) => revealExpanded(e.currentTarget.parentElement!)}>open</button>
              <div data-slot="fold" data-state="open" />
            </div>
          </div>
        </div>
      );
    }
    const { host } = mount(<AnimatedRevealView />);
    const scroller = host.querySelector<HTMLElement>('[data-slot="scroller"]')!;
    const run = host.querySelector<HTMLElement>('[data-slot="animated-run"]')!;
    const fold = host.querySelector<HTMLElement>('[data-slot="fold"]')!;
    const btn = host.querySelector<HTMLButtonElement>('[data-slot="open-btn"]')!;
    let contentHeight = 2000;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => contentHeight });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 500 });
    const rect = (top: number, bottom: number) => ({
      top, bottom, height: bottom - top, left: 0, right: 400, width: 400, x: 0, y: top, toJSON: () => ({})
    });
    scroller.getBoundingClientRect = () => rect(0, 500);
    run.getBoundingClientRect = () => rect(380, 540);
    fold.getAnimations = () => [{ playState: "running" } as Animation];

    act(() => {
      scroller.scrollTop = 1500;
      scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    });
    contentHeight = 2060;
    act(() => { btn.click(); });
    expect(scroller.scrollTop).toBe(1560);
    expect(frames.length).toBe(1);

    // Reader presses PageUp (native scroll event without wheel/touch) while the fold is still growing.
    act(() => {
      scroller.scrollTop = 1200;
      scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    });
    contentHeight = 2160;
    act(() => { frames.shift()?.(performance.now()); });
    expect(scroller.scrollTop).toBe(1200);

    // Rapid open then close mid-animation must stop queued reveal frames before moving scrollTop.
    act(() => {
      scroller.scrollTop = 400;
      scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -300, bubbles: true }));
      scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    });
    run.getBoundingClientRect = () => rect(420, 560);
    act(() => { btn.click(); });
    expect(scroller.scrollTop).toBe(472);
    expect(frames.length).toBe(1);
    fold.setAttribute("data-state", "closed");
    run.getBoundingClientRect = () => rect(420, 620);
    act(() => { frames.shift()?.(performance.now()); });
    expect(scroller.scrollTop).toBe(472);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  }
});
