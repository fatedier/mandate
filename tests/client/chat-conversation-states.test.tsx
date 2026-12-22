import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import type { ApplyOlder } from "@/routes/window/chat/useTranscriptViewport";
import { newThreadState, useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { useOlderLoadsStore } from "@/store/older-loads";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { agentMessage } from "../helpers/typed.js";

afterEach(() => {
  // Unmount before the store the conversation reads is reset under it.
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  useOlderLoadsStore.setState({ byThread: new Map() });
});

// Each test names its own worker or thread: the store's in-flight loads are
// module state, and a load one test leaves hanging must not answer another's.
const page = (threadId: string, messages = [agentMessage({ threadId, content: { type: "text", text: "Draft the notes" } })]) =>
  ({ thread: { id: threadId }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null });

async function render(scope: AgentChatScope) {
  const { host } = await mountAsync(<MemoryRouter><ChatConversation scope={scope} /></MemoryRouter>);
  await settle();
  return host;
}
const has = (host: ParentNode, selector: string) => host.querySelector(selector) !== null;
const retryIn = (el: Element) => [...el.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;

test("a worker's first page that fails is the inline error, not a spinner forever; Retry reads it again", async () => {
  let calls = 0;
  mockFetch(() => {
    calls += 1;
    return calls === 1 ? jsonResponse({ error: "database is locked" }, 500) : jsonResponse(page("t_w1"));
  });
  const host = await render({ type: "worker", workerId: "wkr_w1" });
  const failed = host.querySelector('[data-slot="inline-error"]')!;
  expect(failed.textContent).toContain("Couldn't load the conversation.");
  expect(failed.querySelector("p")!.textContent).toBe("database is locked");
  expect(has(host, '[data-slot="loading-line"]')).toBe(false);
  expect(has(host, ".animate-spin")).toBe(false);
  await act(async () => { retryIn(failed).click(); });
  await settle();
  expect(has(host, '[data-slot="inline-error"]')).toBe(false);
  expect(host.textContent).toContain("Draft the notes");
});

// Older messages load as the reader scrolls near the top: there
// was a "Load 50 older" button to press, which no chat asks of a reader.
// happy-dom lays nothing out: the scroller is given heights by hand, and a
// scroll is its scrollTop set and a scroll event sent. A page lands as the
// store's does, its write run through the `apply` the list passed.
type Thread = ReturnType<typeof olderThread>;
function olderThread(threadId: string, text = "Draft the notes") {
  return {
    ...newThreadState(), threadId, loaded: true, hasMoreOlder: true, oldestSeqLoaded: 100 as number | null,
    messages: [agentMessage({ id: `${threadId}-latest`, threadId, seq: 100, content: { type: "text", text } })]
  };
}
function withNewer(thread: Thread, text = "New"): Thread {
  const seq = (thread.messages.at(-1)?.seq ?? 100) + 1;
  return { ...thread, messages: [...thread.messages, agentMessage({ id: `${thread.threadId}-newer-${seq}`, threadId: thread.threadId, seq, content: { type: "text", text } })] };
}
function sized(host: HTMLElement, size: { content: number; view?: number; hidden?: boolean }) {
  const scroller = host.querySelector<HTMLElement>("[class*='overflow-y-auto']")!;
  const view = () => size.view ?? 500;
  const max = () => Math.max(0, size.content - view());
  let top = scroller.scrollTop;
  // A hidden scroller (display: none) reads all zeros and takes no scroll,
  // and keeps its place for when it is shown again, as in Chromium.
  Object.defineProperty(scroller, "scrollHeight", { get: () => (size.hidden ? 0 : size.content), configurable: true });
  Object.defineProperty(scroller, "clientHeight", { get: () => (size.hidden ? 0 : view()), configurable: true });
  // As in a browser, scrollTop stays within the content: set past the end it
  // stops there, and content shrinking under it pulls it back.
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => (size.hidden ? 0 : (top = Math.min(top, max()))),
    set: (value: number) => { if (!size.hidden) top = Math.max(0, Math.min(value, max())); }
  });
  return scroller;
}
const fromEnd = (scroller: HTMLElement) => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
async function scrollTo(scroller: HTMLElement, top: number) {
  await act(async () => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new window.Event("scroll"));
  });
}
/** The scroller given heights, then scrolled to its end, as a conversation
 *  opens in a browser. */
async function openAtEnd(host: HTMLElement, size: { content: number; view?: number }) {
  const scroller = sized(host, size);
  await scrollTo(scroller, size.content - (size.view ?? 500));
  return scroller;
}
/** onLoadOlder answered by the test, oldest request first: `land(write)` runs
 *  the page's write through `apply`, as the store does, and `land()` answers
 *  with nothing written; `fail` rejects. */
function heldOlder() {
  const open: Array<{ apply: ApplyOlder; resolve: () => void; reject: (err: Error) => void }> = [];
  let calls = 0;
  return {
    get calls() { return calls; },
    onLoadOlder: (apply: ApplyOlder) => {
      calls += 1;
      return new Promise<void>((resolve, reject) => { open.push({ apply, resolve, reject }); });
    },
    land: async (write?: () => void) => {
      const request = open.shift()!;
      await act(async () => {
        if (write) request.apply(write);
        request.resolve();
      });
      await settle();
    },
    fail: async (message: string) => {
      const request = open.shift()!;
      await act(async () => { request.reject(new Error(message)); });
      await settle();
    }
  };
}
const latestButton = (host: HTMLElement) => host.querySelector('[aria-label="Scroll to latest message"]');
/** Runs `body` with the scroller's heights given on the prototype, so they
 *  hold from its first layout (a held first page is decided before paint). */
async function withScrollerHeights(size: { content: number; view?: number }, body: () => Promise<void>) {
  const proto = window.HTMLElement.prototype;
  const own = (el: HTMLElement) => el.className.includes("overflow-y-auto");
  const saved = { scrollHeight: Object.getOwnPropertyDescriptor(proto, "scrollHeight"), clientHeight: Object.getOwnPropertyDescriptor(proto, "clientHeight") };
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get(this: HTMLElement) { return own(this) ? size.content : 0; } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLElement) { return own(this) ? size.view ?? 500 : 0; } });
  try {
    await body();
  } finally {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(proto, key, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
  }
}

// A held first page can come to fill the pane with no new row: a streaming
// reply grows. It is shown then, not when the next older page lands.
test("a held first page is shown once a streaming reply fills the pane", async () => {
  const size = { content: 300 };
  await withScrollerHeights(size, async () => {
    const older = heldOlder();
    const first = olderThread("t_hs", "Latest");
    const list = (thread: Thread) => <ChatMessageList thread={thread} onLoadOlder={older.onLoadOlder} onRetryFailed={() => {}} />;
    const view = await mountAsync(list(first));
    await settle();
    const column = () => view.host.querySelector('[data-slot="transcript-column"]')!;
    expect(column().getAttribute("data-filling")).toBe("true");
    size.content = 800;
    useAgentChatStore.getState().onMessagePatch({ threadId: "t_hs", wakeId: "w_hs", offset: 0, deltaText: "A long reply" });
    await settle(100);
    expect(column().getAttribute("data-filling")).toBeNull();
  });
});

test("a finger that moved the transcript nowhere lets go when it lifts: a swipe across a wide table", async () => {
  const first = { ...olderThread("t_touch_still", "Latest"), hasMoreOlder: false };
  const list = (thread: Thread) => <ChatMessageList thread={thread} onLoadOlder={async () => {}} onRetryFailed={() => {}} />;
  const view = await mountAsync(list(first));
  await settle();
  const size = { content: 3000 };
  const scroller = await openAtEnd(view.host, size);
  const touch = (type: string, y: number) => {
    const event = new window.Event(type, { bubbles: true }) as unknown as { touches: Array<{ clientX: number; clientY: number }>; changedTouches: Array<{ clientX: number; clientY: number }> };
    event.touches = type === "touchend" ? [] : [{ clientX: 100, clientY: y }];
    event.changedTouches = [{ clientX: 100, clientY: y }];
    scroller.dispatchEvent(event as unknown as Event);
  };
  await act(async () => { touch("touchstart", 300); touch("touchmove", 303); });
  expect(latestButton(view.host) !== null).toBe(true);
  await act(async () => { touch("touchend", 303); });
  expect(latestButton(view.host) === null).toBe(true);
  size.content = 3100;
  view.rerender(list(withNewer(first, "One")));
  await settle(40);
  expect(fromEnd(scroller)).toBe(0);
});

test("a wheel turned sideways that does move the transcript up stops following by that move, a pin before it included", async () => {
  const first = { ...olderThread("t_wheel_diag", "Latest"), hasMoreOlder: false };
  const list = (thread: Thread) => <ChatMessageList thread={thread} onLoadOlder={async () => {}} onRetryFailed={() => {}} />;
  const view = await mountAsync(list(first));
  await settle();
  const size = { content: 3000 };
  const scroller = await openAtEnd(view.host, size);
  await act(async () => { scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaX: -20, deltaY: -10, bubbles: true })); });
  expect(latestButton(view.host) === null).toBe(true);
  // The reply grows before the wheel's scroll: the reader, still following, is pinned.
  size.content = 3100;
  view.rerender(list(withNewer(first, "One")));
  await settle(40);
  expect(scroller.scrollTop).toBe(2600);
  // The wheel's scroll: 10px up from the pinned end, under the 24px a scroll alone needs.
  await scrollTo(scroller, 2590);
  expect(latestButton(view.host) !== null).toBe(true);
  size.content = 3200;
  view.rerender(list(withNewer(withNewer(first, "One"), "Two")));
  await settle(40);
  expect(scroller.scrollTop).toBe(2590);
});

// Through the store's own write: a page for another thread (the scope's
// conversation was rotated on the server) cannot be taken, and asked again
// would come back the same, so it is a failure with Retry; an empty page is
// the start, whatever it says of more (the store's rule since before load on
// scroll).
async function storeConversation(threadId: string, older: () => object) {
  const reads: string[] = [];
  mockFetch(({ url }) => {
    if (!url.includes(`/api/agents/threads/${threadId}`)) return jsonResponse({});
    reads.push(url);
    if (url.includes("before=")) return jsonResponse(older());
    return jsonResponse({ ...page(threadId, [agentMessage({ id: `${threadId}-50`, threadId, seq: 50, content: { type: "text", text: "Latest" } })]), hasMore: true });
  });
  const host = await render({ type: "manager", threadId });
  const scroller = await openAtEnd(host, { content: 3000 });
  await scrollTo(scroller, 100);
  await settle();
  return { host, reads };
}

test("an older page the store does not take (another thread's) is a failure with Retry", async () => {
  const { host, reads } = await storeConversation("t_store_x", () => ({ ...page("t_other", [agentMessage({ id: "o-1", threadId: "t_other", seq: 1, content: { type: "text", text: "Elsewhere" } })]), hasMore: true }));
  expect(host.querySelector('[data-slot="inline-error"] p')!.textContent).toBe("The server answered with another conversation.");
  expect(reads.filter((url) => url.includes("before="))).toHaveLength(1);
  await act(async () => { retryIn(host.querySelector('[data-slot="inline-error"]')!).click(); });
  await settle();
  expect(reads.filter((url) => url.includes("before="))).toHaveLength(2);
});

test("an empty older page is the start: the top slot goes, with no failure", async () => {
  const { host, reads } = await storeConversation("t_store_e", () => ({ ...page("t_store_e", []), hasMore: true }));
  expect(reads.filter((url) => url.includes("before="))).toHaveLength(1);
  expect(has(host, '[data-slot="older-slot"]')).toBe(false);
  expect(has(host, '[data-slot="inline-error"]')).toBe(false);
});
