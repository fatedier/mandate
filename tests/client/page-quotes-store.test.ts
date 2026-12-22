import { afterEach, expect, test } from "bun:test";
import { usePageQuotes } from "@/store/page-quotes";

afterEach(() => { usePageQuotes.setState({ byKey: new Map() }); });

const KEY = "personal:thr_g";
const q = (text: string) => ({ path: "index.html", text });
const quotes = (key = KEY) => usePageQuotes.getState().byKey.get(key) ?? [];

test("a quote taken out goes; a send lets go of what it sent and keeps one added meanwhile", () => {
  const { add, remove, sent } = usePageQuotes.getState();
  add(KEY, q("a"));
  add(KEY, q("b"));
  remove(KEY, q("a"));
  expect(quotes()).toEqual([q("b")]);
  const sending = quotes();
  add(KEY, q("c"));
  sent(KEY, sending);
  expect(quotes()).toEqual([q("c")]);
  sent(KEY, [q("c")]);
  expect(usePageQuotes.getState().byKey.has(KEY)).toBe(false);
});
