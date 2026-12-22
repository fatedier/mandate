import { expect, test } from "bun:test";
import {
  PaneReadCursorStore
} from "../src/server/modules/panes/pane-read-cursor.js";

test("PaneReadCursorStore: forget is a no-op for a pane with no cursor", () => {
  const store = new PaneReadCursorStore();
  store.remember("t1", "%1", "a", true);
  store.forget("t1", "%2");
  expect(store.get("t1", "%1")).not.toBeNull();
});

test("PaneReadCursorStore: a reset thread starts its streak over", () => {
  const store = new PaneReadCursorStore();
  store.remember("t1", "%1", "a", false);
  store.remember("t1", "%1", "a", false);
  store.resetThread("t1");
  expect(store.remember("t1", "%1", "a", false)).toBe(1);
});
