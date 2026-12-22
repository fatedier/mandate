import { afterEach, expect, jest, test } from "bun:test";
import { act, Activity } from "react";
import { AgentPageFrame, AGENT_PAGE_ID, PAGE_HOLD_MAX_MS } from "@/routes/personal/page/AgentPageFrame";
import { PageShownContext } from "@/lib/page-shown";
import { AGENT_PAGE_BUILTINS, type AgentPageDataDto } from "@shared/api/agent-page";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, type Mounted } from "../helpers/mount.js";
import { fakeClock } from "../helpers/fake-clock.js";

let mounted: Mounted | null = null;
afterEach(() => { runCleanups(); mounted = null; });

const DATA: Record<string, AgentPageDataDto> = {
  threads: { name: "threads", value: [{ id: "thr_1" }], at: "2026-10-20T10:00:00.000Z", error: null }
};

interface Calls { subscribed: string[]; unsubscribed: string[]; submitted: unknown[]; opened: string[]; went: string[]; fields: Array<Record<string, string>>; focus: boolean[]; quotes: string[]; quotable: boolean[]; quoteEnds: number }

const SITE = { "index.html": "<h1>Today</h1>", "orders/list.html": "<h1>Orders</h1>" };

async function render(over: { held?: Record<string, string>; data?: (name: string) => AgentPageDataDto | null; submit?: (value: unknown) => Promise<{ ok: boolean; error?: string }>; path?: string } = {}) {
  const calls: Calls = { subscribed: [], unsubscribed: [], submitted: [], opened: [], went: [], fields: [], focus: [], quotes: [], quotable: [], quoteEnds: 0 };
  const props = {
    version: { revision: 3, pages: SITE as Record<string, string> },
    path: over.path ?? "index.html",
    onGo: (path: string) => { calls.went.push(path); },
    held: over.held ?? {},
    onFields: (values: Record<string, string>) => { calls.fields.push(values); },
    onFocus: (inField: boolean) => { calls.focus.push(inField); },
    data: over.data ?? ((name: string) => DATA[name] ?? null),
    subscribe: (name: string) => { calls.subscribed.push(name); },
    unsubscribe: (name: string) => { calls.unsubscribed.push(name); },
    submit: over.submit ?? (async (value: unknown) => { calls.submitted.push(value); return { ok: true }; }),
    open: (path: string) => { calls.opened.push(path); },
    quoting: false,
    onQuotable: (any: boolean) => { calls.quotable.push(any); },
    onQuote: (text: string) => { calls.quotes.push(text); },
    onQuoteEnd: () => { calls.quoteEnds += 1; }
  };
  mounted = await mountAsync(<Activity mode="visible"><PageShownContext.Provider value={true}><AgentPageFrame {...props} /></PageShownContext.Provider></Activity>);
  const frame = mounted.host.querySelector("iframe")!;
  const posted: Array<Record<string, unknown>> = [];
  (frame.contentWindow as Window).postMessage = ((message: Record<string, unknown>) => { posted.push(message); }) as Window["postMessage"];
  const fromFrame = (data: Record<string, unknown>) => act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", { data: { ...data, pageId: AGENT_PAGE_ID }, source: frame.contentWindow as Window }));
  });
  // As in a page kept while another shows (shell/KeptPage).
  const shown = (mode: "visible" | "hidden", over: Partial<typeof props> = {}) => act(async () => {
    mounted!.rerender(<Activity mode={mode}><PageShownContext.Provider value={mode === "visible"}><AgentPageFrame {...props} {...over} /></PageShownContext.Provider></Activity>);
  });
  return { frame, posted, calls, fromFrame, props, shown };
}

const frames = () => [...mounted!.host.querySelectorAll("iframe")];
/** What the host posts to this frame. */
function caught(frame: HTMLIFrameElement) {
  const posted: Array<Record<string, unknown>> = [];
  (frame.contentWindow as Window).postMessage = ((message: Record<string, unknown>) => { posted.push(message); }) as Window["postMessage"];
  return posted;
}
const fromFrameOf = (frame: HTMLIFrameElement, data: Record<string, unknown>) => act(async () => {
  window.dispatchEvent(new window.MessageEvent("message", { data: { ...data, pageId: AGENT_PAGE_ID }, source: frame.contentWindow as Window }));
});
test("the next page is asked as soon as its document is read, with data still to come: it judges that itself", async () => {
  const t = await render({ data: (name) => (name === "prom" ? null : DATA[name] ?? null) });
  await t.shown("visible", { path: "orders/list.html" });
  const next = frames()[1]!;
  const posted = caught(next);
  await fromFrameOf(next, { type: "mandate.page.subscribe", name: "prom" });
  await fromFrameOf(next, { type: "mandate.page.get", name: "prom", reqId: 1 });
  await fromFrameOf(next, { type: "mandate.page.ready" });
  expect(posted.at(-1)).toEqual({ type: "mandate.page.whenDrawn" });
  expect(frames().length).toBe(2);
  // What it says when it has its data and has painted (page-bridge).
  await fromFrameOf(next, { type: "mandate.page.drawn" });
  expect(frames().length === 1 && frames()[0] === next).toBe(true);
});

test("the page in sight goes after a while when the next never says it has drawn", async () => {
  const t = await render();
  // The fake clock from here: the mount waits on the real one.
  fakeClock();
  await t.shown("visible", { path: "orders/list.html" });
  await act(async () => { jest.advanceTimersByTime(PAGE_HOLD_MAX_MS - 1); });
  expect(frames().length).toBe(2);
  await act(async () => { jest.advanceTimersByTime(1); });
  expect(frames().length).toBe(1);
  expect(frames()[0]!.getAttribute("srcdoc")).toContain("<h1>Orders</h1>");
});

test("a submit calls submit and posts its result; a refused one never reaches it", async () => {
  const t = await render();
  await t.fromFrame({ type: "mandate.page.submit", value: { pick: "c" }, reqId: 4 });
  expect(t.calls.submitted).toStrictEqual([{ pick: "c" }]);
  expect(t.posted).toStrictEqual([{ type: "mandate.page.result", reqId: 4, ok: true }]);
  await t.fromFrame({ type: "mandate.page.submit", value: "x".repeat(10_000), reqId: 5 });
  expect(t.calls.submitted.length).toBe(1);
  expect(t.posted.at(-1)).toEqual({ type: "mandate.page.result", reqId: 5, ok: false, error: "an answer is at most 8 KB of JSON" });
  const failing = await render({ submit: async () => ({ ok: false, error: "the answer is not JSON" }) });
  await failing.fromFrame({ type: "mandate.page.submit", value: 1, reqId: 6 });
  expect(failing.posted).toStrictEqual([{ type: "mandate.page.result", reqId: 6, ok: false, error: "the answer is not JSON" }]);
});

test("a message that breaks the host's check is refused, never left hanging", async () => {
  const t = await render();
  const breaking = { pageId: AGENT_PAGE_ID, reqId: 9, get type(): string { throw new Error("broken"); } };
  await act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", { data: breaking, source: t.frame.contentWindow as Window }));
  });
  expect(t.posted).toStrictEqual([{ type: "mandate.page.result", reqId: 9, ok: false, error: "not a message the host takes" }]);
});

test("Esc in the focused page reaches the page pane, as it does a worker's", async () => {
  const keysIn = async (paneMode: string | null) => {
    const props = {
      version: { revision: 1, pages: { "index.html": "<input>" } }, path: "index.html", onGo: () => {}, held: {}, onFields: () => {}, onFocus: () => {},
      data: () => null, subscribe: () => {}, unsubscribe: () => {}, submit: async () => ({ ok: true }), open: () => {}
    };
    const m = await mountAsync(<div {...(paneMode ? { "data-pane-mode": paneMode } : {})}><AgentPageFrame {...props} /></div>);
    const frame = m.host.querySelector("iframe")!;
    const keys: string[] = [];
    m.host.addEventListener("keydown", (event) => { keys.push((event as KeyboardEvent).key); });
    frame.focus();
    await act(async () => {
      window.dispatchEvent(new window.MessageEvent("message", { data: { type: "mandate.canvas.key", canvasId: AGENT_PAGE_ID, key: "Escape" }, source: frame.contentWindow as Window }));
    });
    m.unmount();
    return keys;
  };
  expect(await keysIn("page")).toEqual(["Escape"]);
  expect(await keysIn(null)).toEqual([]);
});

test("a page cannot make the host hold more than its limits: gets waiting, sources followed", async () => {
  const t = await render({ data: () => null });
  for (let reqId = 1; reqId <= 101; reqId += 1) await t.fromFrame({ type: "mandate.page.get", name: "missing", reqId });
  expect(t.posted).toStrictEqual([{ type: "mandate.page.result", reqId: 101, ok: false, error: "too many requests waiting" }]);
  const many = await render({ data: () => null });
  for (let i = 0; i < 40; i += 1) await many.fromFrame({ type: "mandate.page.subscribe", name: `source_${i}` });
  // Every built-in and twenty sources of its own.
  expect(many.calls.subscribed.length).toBe(AGENT_PAGE_BUILTINS.length + 20);
  await many.fromFrame({ type: "mandate.page.get", name: "source_39", reqId: 1 });
  expect(many.posted).toStrictEqual([{ type: "mandate.page.result", reqId: 1, ok: false, error: "too many sources followed" }]);
});

test("a first version that comes while its page is hidden makes no frame until the page shows", async () => {
  const props = { version: { revision: 1, pages: { "index.html": "<h1>First</h1>" } }, path: "index.html", onGo: () => {}, held: {}, onFields: () => {}, onFocus: () => {}, data: () => null, subscribe: () => {}, unsubscribe: () => {}, submit: async () => ({ ok: true }), open: () => {} };
  mounted = await mountAsync(<Activity mode="hidden"><PageShownContext.Provider value={false}><AgentPageFrame {...props} /></PageShownContext.Provider></Activity>);
  expect(mounted.host.querySelector("iframe") === null).toBe(true);
  await act(async () => { mounted!.rerender(<Activity mode="visible"><PageShownContext.Provider value={true}><AgentPageFrame {...props} /></PageShownContext.Provider></Activity>); });
  expect(mounted.host.querySelector("iframe")?.getAttribute("srcdoc")).toContain("<h1>First</h1>");
});
