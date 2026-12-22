import { expect, test } from "bun:test";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { onCleanup } from "../helpers/cleanup.js";
import { mount, typeInto } from "../helpers/mount.js";

/** The composer's layout as a test sets it (happy-dom lays nothing out): its
 *  content height and width, and its resize observer, captured so a test can
 *  say "it resized". */
function stubLayout() {
  const layout = { content: 44, width: 324, resized: (() => {}) as () => void };
  const proto = window.HTMLTextAreaElement.prototype;
  const savedObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback: () => void) { layout.resized = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => layout.content });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => layout.width });
  onCleanup(() => {
    globalThis.ResizeObserver = savedObserver;
    delete (proto as unknown as Record<string, unknown>).scrollHeight;
    delete (proto as unknown as Record<string, unknown>).offsetWidth;
  });
  return layout;
}

test("below its cap the composer shows no scrollbar; past it, it scrolls", () => {
  const layout = stubLayout();
  layout.content = 49;
  const { host } = mount(<ChatInput scope={{ type: "personal", threadId: "thr_g" }} onSend={() => {}} />);
  const ta = host.querySelector("textarea")!;
  expect(ta.style.overflowY).toBe("hidden");
  layout.content = 400; // eight lines are the cap
  typeInto(ta, "a long message\n".repeat(20));
  expect(ta.style.overflowY).toBe("auto");
});
