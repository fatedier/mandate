import { afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { ImageLightbox } from "@/components/ImageViewer";
import { UserMessage } from "@/routes/window/chat/UserMessage";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

/** A chat image opens in place, over the page: a new tab of a `data:` URL is
 *  one Chrome refuses to load (it stays blank until reloaded). */

afterEach(runCleanups);

const viewer = () => document.querySelector<HTMLElement>('[role="dialog"]:not([data-state="closed"])');
const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
const escape = () => act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

function attachedImage() {
  const { host } = mount(
    <UserMessage
      text="see this"
      status="persisted"
      attachments={[{ type: "image", id: "a1", name: "screen.png", mediaType: "image/png", data: "AAAA", sizeBytes: 10 }]}
    />
  );
  return host.querySelector<HTMLButtonElement>('[data-slot="user-bubble"] button[data-slot="image-open"]');
}

// A chat page carries each image's address, not its bytes: the transcript
// draws a thumbnail and the viewer the original, each fetched when drawn.
// One just sent, before the server has it, has its own bytes still.
test("an image with an address draws its thumbnail and opens its original; one just sent draws its own bytes", () => {
  const url = "/api/agents/messages/msg_1/images/a1";
  const { host } = mount(
    <UserMessage text="see this" status="persisted" attachments={[{ type: "image", id: "a1", name: "screen.png", mediaType: "image/png", data: "", sizeBytes: 2_000_000, url }]} />
  );
  expect(host.querySelector('[data-slot="user-bubble"] img')!.getAttribute("src")).toBe(`${url}?size=thumb`);
  click(host.querySelector('[data-slot="user-bubble"] button[data-slot="image-open"]'));
  expect(viewer()!.querySelector("img")!.getAttribute("src")).toBe(url);
  escape();
  const local = attachedImage();
  expect(local!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,AAAA");
});

// The picture viewer chat thumbnails open, made a component the report's
// pictures open too: over the page, the picture fitted, × / Esc / a press
// beside it close it; with paging, ‹ › and ← → step and the bottom says
// where it is.

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const named = (name: string) => document.querySelector<HTMLButtonElement>(`[role="dialog"] button[aria-label="${name}"]`);
const counter = () => document.querySelector('[data-slot="lightbox-count"]')?.textContent ?? null;
const key = (k: string) => act(() => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });

const PICTURES = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png", "g.png"];
const CAPTIONS = ["", "", "c Invalid input blocked", "", "", "", ""];

function Paged({ start = 2 }: { start?: number }) {
  const [index, setIndex] = useState<number | null>(start);
  return (
    <ImageLightbox
      open={index !== null}
      onOpenChange={(open) => { if (!open) setIndex(null); }}
      src={index === null ? "" : PICTURES[index]!}
      alt={index === null ? "" : CAPTIONS[index] || PICTURES[index]!}
      paging={index === null ? undefined : {
        index,
        count: PICTURES.length,
        caption: CAPTIONS[index]!,
        prevSrc: index > 0 ? PICTURES[index - 1] : undefined,
        nextSrc: index < PICTURES.length - 1 ? PICTURES[index + 1] : undefined,
        onStep: (delta) => setIndex((i) => {
          if (i === null) return null;
          const next = i + delta;
          return next >= 0 && next < PICTURES.length ? next : i;
        })
      }}
    />
  );
}

function dispatchTouch(
  target: EventTarget,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  points: Array<{ clientX: number; clientY: number }>
) {
  const event = new window.Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
  const list = Object.assign(
    points.map((p, i) => ({ identifier: i, target, ...p })),
    { item: (i: number) => points[i] ?? null }
  );
  Object.defineProperty(event, "touches", { value: list });
  Object.defineProperty(event, "changedTouches", { value: list });
  act(() => { target.dispatchEvent(event); });
  return event;
}

test("paged: the position and caption at the bottom; ‹ › and ← → step and stop at ends; Esc closes", () => {
  mount(<Paged />);
  expect(counter()).toBe("3 / 7 · c Invalid input blocked");
  expect(dialog()!.querySelector("img")!.getAttribute("src")).toBe("c.png");
  const before = dialog()!.querySelector("img");
  act(() => { named("Next picture")!.click(); });
  expect(counter()).toBe("4 / 7");
  // A new picture element: the old picture never shows under the new count while it loads.
  expect(dialog()!.querySelector("img") === before).toBe(false);
  // Leaving slide animates out smoothly alongside the incoming slide.
  expect(dialog()!.querySelector('[data-slot="lightbox-leaving"] img')?.getAttribute("src")).toBe("c.png");
  key("ArrowLeft");
  key("ArrowLeft");
  expect(counter()).toBe("2 / 7");
  key("ArrowRight");
  expect(dialog()!.querySelector("img")!.getAttribute("src")).toBe("c.png");
  act(() => { named("Previous picture")!.click(); });
  act(() => { named("Previous picture")!.click(); });
  expect(counter()).toBe("1 / 7");
  expect(named("Previous picture")!.disabled).toBe(true);
  // Disabled paging arrows must stay hit-testable so clicking them does not hit the backdrop and close the lightbox.
  expect(named("Previous picture")!.className).not.toContain("disabled:pointer-events-none");
  act(() => { named("Previous picture")!.click(); });
  expect(dialog() === null).toBe(false);
  // Boundary clamping: ArrowLeft at the first picture stays on 1 / 7.
  key("ArrowLeft");
  expect(counter()).toBe("1 / 7");
  key("Escape");
  expect(dialog() === null).toBe(true);
});

test("touch swipe steps left and right with live peek preview and stops with damping at the ends", () => {
  mount(<Paged start={1} />);
  const surface = dialog()!;
  expect(counter()).toBe("2 / 7");

  // Swipe left (>= 48px) peeks next slide while dragging and advances on release.
  dispatchTouch(surface, "touchstart", [{ clientX: 240, clientY: 200 }]);
  dispatchTouch(surface, "touchmove", [{ clientX: 160, clientY: 204 }]);
  expect(surface.querySelector('[data-slot="lightbox-peek"] img')?.getAttribute("src")).toBe("c.png");
  dispatchTouch(surface, "touchend", []);
  expect(counter()).toBe("3 / 7 · c Invalid input blocked");
  // Trailing synthetic click on the dark backdrop right after a swipe must not close the lightbox.
  click(surface);
  expect(dialog() === null).toBe(false);

  // Swipe right steps back to 2 / 7.
  dispatchTouch(surface, "touchstart", [{ clientX: 120, clientY: 200 }]);
  dispatchTouch(surface, "touchmove", [{ clientX: 200, clientY: 202 }]);
  expect(surface.querySelector('[data-slot="lightbox-peek"] img')?.getAttribute("src")).toBe("b.png");
  dispatchTouch(surface, "touchend", []);
  expect(counter()).toBe("2 / 7");

  // Small slow drag under threshold snaps back without stepping.
  const origNow = performance.now.bind(performance);
  let fakeNow = 1_000;
  performance.now = () => fakeNow;
  try {
    dispatchTouch(surface, "touchstart", [{ clientX: 200, clientY: 200 }]);
    fakeNow = 1_400;
    dispatchTouch(surface, "touchmove", [{ clientX: 170, clientY: 200 }]);
    dispatchTouch(surface, "touchend", []);
    expect(counter()).toBe("2 / 7");

    // Short fast flick (>= 24px and >= 0.35 px/ms) advances.
    dispatchTouch(surface, "touchstart", [{ clientX: 200, clientY: 200 }]);
    fakeNow = 1_440;
    dispatchTouch(surface, "touchmove", [{ clientX: 170, clientY: 200 }]);
    dispatchTouch(surface, "touchend", []);
    expect(counter()).toBe("3 / 7 · c Invalid input blocked");
  } finally {
    performance.now = origNow;
  }
});

test("touch swipe at the first or last picture applies edge damping and does not wrap", () => {
  mount(<Paged start={0} />);
  const surface = dialog()!;
  expect(counter()).toBe("1 / 7");
  expect(named("Previous picture")!.disabled).toBe(true);

  dispatchTouch(surface, "touchstart", [{ clientX: 100, clientY: 200 }]);
  dispatchTouch(surface, "touchmove", [{ clientX: 200, clientY: 200 }]);
  // Edge damping scales visual offset (100 * 0.28 = 28px) and renders no peek neighbor.
  expect(surface.querySelector("img")!.style.transform).toBe("translate3d(28px, 0, 0)");
  expect(surface.querySelector('[data-slot="lightbox-peek"]') === null).toBe(true);
  dispatchTouch(surface, "touchend", []);
  expect(counter()).toBe("1 / 7");
});
