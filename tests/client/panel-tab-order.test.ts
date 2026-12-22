import { expect, test } from "bun:test";
import { reconciledOrder } from "@/lib/panel-tabs";

// A right panel's tabs in the order the person dragged them into: the ids
// ordered first, the rest after them as the row has them; a drop moves a tab
// to the place of the one it was dropped on, in the panel's whole order.

test("an order, once there, lists every tab: one that comes goes last, one gone leaves", () => {
  expect(reconciledOrder(["b", "a"], ["a", "b", "c"])).toEqual(["b", "a", "c"]);
  expect(reconciledOrder(["b", "t", "a"], ["a", "b"])).toEqual(["b", "a"]);
  expect(reconciledOrder(["b", "a"], ["b", "a"])).toEqual(["b", "a"]);
});

test("tabs that came while the order was not looked after go last in the order they came, the server's by when it made them", () => {
  const came = new Map([["reply:r1", 100], ["thread:t1", 200]]);
  expect(reconciledOrder(["c"], ["c", "thread:t1", "reply:r1", "x"], (id) => came.get(id) ?? Infinity)).toEqual(["c", "reply:r1", "thread:t1", "x"]);
});
