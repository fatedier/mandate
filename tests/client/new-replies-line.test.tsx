import { afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { ChatMessageList } from "../../src/client/routes/window/chat/ChatMessageList.js";
import { useReadPoint, useSeenNewLines } from "../../src/client/routes/window/chat/new-replies.js";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "../../src/client/store/agent-chat.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, mountAsync, settle } from "../helpers/mount.js";

// Back in a conversation after a while, the user's eye goes to the newest
// message: a line marks where what they have not read begins, and while that
// line is above the view a bar says how many replies are new and goes to it.

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  useSeenNewLines.setState({ seen: new Set() });
});

const row = (seq: number, m: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">): AgentMessage => ({
  id: `m${seq}`, threadId: "t1", seq, source: "self", sourceThreadId: null, wakeId: `w${seq}`,
  createdAt: `2026-11-12T07:${String(seq).padStart(2, "0")}:00.000Z`, ...m
} as AgentMessage);
const you = (seq: number, text: string) => row(seq, { role: "user", source: "user", wakeId: null, content: { type: "text", text } });
const reply = (seq: number, text: string) => row(seq, { role: "assistant", content: { type: "assistant", text } });
const notice = (seq: number, text: string) => row(seq, { role: "user", source: "thread-notice", wakeId: null, content: { type: "text", text } });

const conversation = [
  you(1, "Did the tests pass?"),
  reply(2, "Still running."),
  notice(3, "[Thread notice] Duty thread \"Water tank watch\" (thr_d): reports.\nReport:\nThe tank is low."),
  reply(4, "The low-water rule fired."),
  reply(5, "Order #12 waits for your approval.")
];

/** happy-dom has no IntersectionObserver: one the test drives, saying
 *  whether the line is above the view or in it. */
function lineObserver() {
  const made: Array<{ cb: IntersectionObserverCallback; targets: Element[] }> = [];
  class FakeObserver {
    targets: Element[] = [];
    constructor(public cb: IntersectionObserverCallback) { made.push(this); }
    observe(target: Element) { this.targets.push(target); }
    unobserve() {}
    disconnect() { this.targets = []; }
    takeRecords() { return []; }
  }
  for (const target of [globalThis, window] as Array<Record<string, unknown>>) {
    const own = Object.getOwnPropertyDescriptor(target, "IntersectionObserver");
    Object.defineProperty(target, "IntersectionObserver", { value: FakeObserver, configurable: true, writable: true });
    onCleanup(() => {
      if (own) Object.defineProperty(target, "IntersectionObserver", own);
      else delete target.IntersectionObserver;
    });
  }
  return (where: "above" | "in" | "below") => act(() => {
    for (const o of made) {
      for (const t of o.targets) {
        const top = where === "above" ? -200 : where === "in" ? 100 : 900;
        o.cb([{ target: t, isIntersecting: where === "in", boundingClientRect: { top }, rootBounds: { top: 0 } } as unknown as IntersectionObserverEntry], o as unknown as IntersectionObserver);
      }
    }
  });
}

async function render(newSince: number | null, state: Partial<ThreadState> = {}) {
  const thread: ThreadState = { ...newThreadState(), threadId: "t1", loaded: true, messages: conversation, oldestSeqLoaded: 1, ...state };
  const mounted = await mountAsync(<ChatMessageList thread={thread} onLoadOlder={async () => {}} newSince={newSince} />);
  await settle();
  return mounted.host;
}
const lineOf = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-slot="new-replies-line"]');
const barOf = (host: HTMLElement) => [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Jump to the first new reply") ?? null;

test("a browser tab in the back counts as out of sight", () => {
  let state: DocumentVisibilityState = "visible";
  const own = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  onCleanup(() => {
    if (own) Object.defineProperty(document, "visibilityState", own);
    else delete (document as { visibilityState?: unknown }).visibilityState;
  });
  const set: { seen?: (n: number) => void } = {};
  function Probe() {
    const [seen, setSeen] = useState(3);
    set.seen = setSeen;
    return <span data-point>{String(useReadPoint("t1", seen, true))}</span>;
  }
  const { host } = mount(<Probe />);
  const point = () => host.querySelector("[data-point]")!.textContent;
  expect(point()).toBe("3");
  act(() => { set.seen!(6); });
  const flip = (next: DocumentVisibilityState) => act(() => { state = next; document.dispatchEvent(new CustomEvent("visibilitychange")); });
  flip("hidden");
  expect(point()).toBe("null");
  flip("visible");
  expect(point()).toBe("6");
});

// The newest page may hold only notices or tool work while a reply waits on
// the page before it: the older pages are looked through all the same.
test("with no reply on the newest page, the older pages are still read back to the point", async () => {
  lineObserver();
  let asked = 0;
  const thread: ThreadState = { ...newThreadState(), threadId: "t1", loaded: true, hasMoreOlder: true, oldestSeqLoaded: 10, messages: [notice(10, "[Thread notice] Worker release (w): stopped."), notice(11, "[Thread notice] Worker docs (w): stopped.")] };
  await mountAsync(<ChatMessageList thread={thread} onLoadOlder={async () => { asked += 1; }} newSince={5} />);
  await settle();
  expect(asked).toBeGreaterThan(0);
});

// A message that failed to send went nowhere: it is not the user writing.
test("a message that failed to send does not take the line away", async () => {
  lineObserver();
  const pending: ThreadState["pendingUserMessages"] = new Map([["local-1", { localId: "local-1", content: "Merge it.", createdAt: "2026-11-12T06:59:00.000Z", status: "failed" }]]);
  expect(lineOf(await render(2, { pendingUserMessages: pending }))?.textContent).toBe("New");
});

// A scrollbar drag or Home and End move the line from above the view to
// below it (or back) without it ever crossing the view, which the observer
// alone never reports: the scroll itself is measured.
test("a jump from above the view to below it hides the bar, and back shows it", async () => {
  const moveTo = lineObserver();
  const host = await render(2);
  await moveTo("above");
  expect(barOf(host) !== null).toBe(true);
  const scroller = host.querySelector<HTMLElement>(".overflow-y-auto")!;
  const line = lineOf(host)!;
  const place = (top: number) => act(() => {
    Object.defineProperty(line, "getBoundingClientRect", { configurable: true, value: () => ({ top, bottom: top + 12, left: 0, right: 0, width: 0, height: 12 }) });
    Object.defineProperty(scroller, "getBoundingClientRect", { configurable: true, value: () => ({ top: 0, bottom: 600, left: 0, right: 0, width: 0, height: 600 }) });
    scroller.dispatchEvent(new CustomEvent("scroll"));
  });
  place(900);
  expect(barOf(host) === null).toBe(true);
  place(-300);
  expect(barOf(host) !== null).toBe(true);
});

test("a line seen stays seen though the conversation's list is drawn anew (a page resized across the phone's width)", async () => {
  const moveTo = lineObserver();
  const first = await mountAsync(<ChatMessageList thread={{ ...newThreadState(), threadId: "t1", loaded: true, messages: conversation, oldestSeqLoaded: 1 }} onLoadOlder={async () => {}} newSince={2} />);
  await settle();
  await moveTo("in");
  first.unmount();
  const host = await render(2);
  await moveTo("above");
  expect(barOf(host) === null).toBe(true);
});
