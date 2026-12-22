import { expect, test } from "bun:test";
import { pagePathOf, readPageFrameMessage } from "@/routes/personal/page/page-bridge";
const PAGE = "agent-page";

test("the host drops page messages of the wrong shape, an oversized submit, and paths that are not Mandate's", () => {
  const read = (data: unknown) => readPageFrameMessage(data, PAGE);
  // Well formed.
  expect(read({ type: "mandate.page.get", name: "threads", reqId: 1, pageId: PAGE })).toEqual({ type: "get", name: "threads", reqId: 1 });
  expect(read({ type: "mandate.page.subscribe", name: "soil-sensors", pageId: PAGE })).toEqual({ type: "subscribe", name: "soil-sensors" });
  expect(read({ type: "mandate.page.open", path: "/home", pageId: PAGE })).toEqual({ type: "open", path: "/home" });
  expect(read({ type: "mandate.page.go", path: "orders/list.html", pageId: PAGE })).toEqual({ type: "go", path: "orders/list.html" });
  expect(read({ type: "mandate.page.submit", value: { pick: "c" }, reqId: 3, pageId: PAGE })).toEqual({ type: "submit", value: { pick: "c" }, reqId: 3 });
  // Junk: another page, no type, a bad name or id.
  for (const junk of [
    null, "mandate.page.get", { type: "mandate.page.get", name: "threads", reqId: 1, pageId: "other" },
    { type: "mandate.page.get", name: "../etc", reqId: 1, pageId: PAGE }, { type: "mandate.page.get", name: "threads", reqId: 0, pageId: PAGE },
    { type: "mandate.page.get", name: "threads", reqId: "1", pageId: PAGE }, { type: "mandate.canvas.go", path: "x", pageId: PAGE },
    { type: "mandate.page.focus", inField: "yes", pageId: PAGE }, { type: "mandate.page.fields", values: [], pageId: PAGE },
    { type: "mandate.page.go", path: "", pageId: PAGE }, { type: "mandate.page.go", path: 3, pageId: PAGE }, { type: "mandate.page.go", path: `${"x".repeat(2000)}.html`, pageId: PAGE }
  ]) expect(read(junk)).toBeNull();
  // A 1 MB submit, or one that is not JSON, is refused with why.
  expect(read({ type: "mandate.page.submit", value: "x".repeat(1_000_000), reqId: 4, pageId: PAGE })).toEqual({ type: "refused", reqId: 4, error: "an answer is at most 8 KB of JSON" });
  expect(read({ type: "mandate.page.submit", value: "é".repeat(4_096), reqId: 5, pageId: PAGE })).toMatchObject({ type: "refused" });
  expect(read({ type: "mandate.page.submit", value: undefined, reqId: 6, pageId: PAGE })).toEqual({ type: "refused", reqId: 6, error: "submit takes a JSON value" });
  // What a message can carry and JSON cannot is refused, not turned into {}.
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const value of [new Map([["a", 1]]), new Set([1]), new ArrayBuffer(10_000), new Date(0), cycle, [Number.NaN], { a: new Uint8Array(4) }]) {
    expect(read({ type: "mandate.page.submit", value, reqId: 7, pageId: PAGE })).toEqual({ type: "refused", reqId: 7, error: "submit takes a JSON value" });
  }
  expect(read({ type: "mandate.page.submit", value: { a: [1, "b", null, true, { c: 2 }] }, reqId: 8, pageId: PAGE })).toMatchObject({ type: "submit" });
  // A field left undefined goes as JSON has it: the key dropped, an array's slot null.
  const loose = { pick: "c", note: undefined, marks: [1, undefined] };
  expect(read({ type: "mandate.page.submit", value: loose, reqId: 10, pageId: PAGE })).toEqual({ type: "submit", value: loose, reqId: 10 });
  expect(JSON.stringify(loose)).toBe('{"pick":"c","marks":[1,null]}');
  // One value shared many times over: refused at once, not walked 2^40 times.
  let shared: unknown = 1;
  for (let i = 0; i < 40; i += 1) shared = [shared, shared];
  const started = performance.now();
  expect(read({ type: "mandate.page.submit", value: shared, reqId: 9, pageId: PAGE })).toMatchObject({ type: "refused" });
  expect(performance.now() - started).toBeLessThan(1000);
  // One large string or key shared many times over: refused by counting,
  // before any JSON is built.
  const stringify = JSON.stringify;
  let longest = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const text = stringify(...args);
    longest = Math.max(longest, text?.length ?? 0);
    return text;
  }) as typeof JSON.stringify;
  try {
    expect(read({ type: "mandate.page.submit", value: Array(2000).fill({ s: "x".repeat(32_768) }), reqId: 11, pageId: PAGE })).toEqual({ type: "refused", reqId: 11, error: "an answer is at most 8 KB of JSON" });
    expect(read({ type: "mandate.page.submit", value: Array(500).fill("x".repeat(32_768)), reqId: 13, pageId: PAGE })).toEqual({ type: "refused", reqId: 13, error: "an answer is at most 8 KB of JSON" });
    expect(read({ type: "mandate.page.submit", value: Array(2000).fill({ ["k".repeat(32_768)]: 1 }), reqId: 12, pageId: PAGE })).toEqual({ type: "refused", reqId: 12, error: "an answer is at most 8 KB of JSON" });
  } finally {
    JSON.stringify = stringify;
  }
  expect(longest).toBeLessThan(100_000);
  // The limit is exact: a string of 8,190 characters is 8,192 bytes as JSON.
  expect(read({ type: "mandate.page.submit", value: "x".repeat(8190), reqId: 14, pageId: PAGE })).toMatchObject({ type: "submit" });
  expect(read({ type: "mandate.page.submit", value: "x".repeat(8191), reqId: 15, pageId: PAGE })).toMatchObject({ type: "refused" });
  // An array's own methods are never called.
  expect(read({ type: "mandate.page.submit", value: Object.assign([1, 2], { every: 0 }), reqId: 10, pageId: PAGE })).toMatchObject({ type: "submit" });
  // Paths: only Mandate's pages.
  for (const path of ["https://evil.example", "javascript:alert(1)", "//evil.example/threads/x", "/threads/x/../../etc", "/threads/", "/tasks/", "/tasks/a/b", "/api/agent-page", "/canvas/a b", "threads/x", "/home?x=1", "/threads/thr_1?worker=a&b=c"]) {
    expect([path, pagePathOf(path)]).toEqual([path, null]);
    expect(read({ type: "mandate.page.open", path, pageId: PAGE })).toBeNull();
  }
  for (const path of ["/agent", "/projects", "/home", "/tasks", "/tasks/tsk_123", "/threads/thr_1", "/threads/thr_1?worker=wkr_2", "/canvas/cnv_9"]) expect(pagePathOf(path)).toBe(path);
  // Fields keep strings only, within their limits.
  expect(read({ type: "mandate.page.fields", values: { a: "x", b: 3, c: "y".repeat(20_001) }, pageId: PAGE })).toEqual({ type: "fields", values: { a: "x" } });
});

// ── What the user typed, and only that ───────────────────────────────────
test("the host takes a page's quote folded to one line of at most 500 characters, and its other quoting messages", () => {
  const read = (data: Record<string, unknown>) => readPageFrameMessage({ ...data, pageId: PAGE }, PAGE);
  expect(read({ type: "mandate.page.quotable", any: true })).toEqual({ type: "quotable", any: true });
  expect(read({ type: "mandate.page.quotable", any: "yes" })).toBeNull();
  expect(read({ type: "mandate.page.quoteEnd" })).toEqual({ type: "quoteEnd" });
  expect(read({ type: "mandate.page.quote", text: "  Order  #12\n\n waits \t" })).toEqual({ type: "quote", text: "Order #12 waits" });
  // Cut by characters, never inside one.
  const long = read({ type: "mandate.page.quote", text: "😀".repeat(600) }) as { text: string };
  expect(Array.from(long.text)).toHaveLength(500);
  expect(long.text).toBe("😀".repeat(500));
  for (const text of ["", "  \n ", 42, null]) expect(read({ type: "mandate.page.quote", text })).toBeNull();
});
