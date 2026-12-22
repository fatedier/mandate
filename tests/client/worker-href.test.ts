import { expect, test } from "bun:test";
import { workerInThreadHref } from "../../src/client/lib/worker-href.js";

// A worker opens in its owner thread's panel; the tab, when named, is the
// page it opens on.
test("workerInThreadHref is the owner thread with the worker, and its tab when named", () => {
  expect(workerInThreadHref("thr 1", "feat/a#1")).toBe("/threads/thr%201?worker=feat%2Fa%231");
  expect(workerInThreadHref("thr_1", "wkr_a", "terminal")).toBe("/threads/thr_1?worker=wkr_a&tab=terminal");
});
