import { expect, test } from "bun:test";
import { parseParentPid, processExists, watchParent } from "../src/server/platform/process/parent-watch";

/** A hand-cranked interval so the test drives time. */
function fakeTimers() {
  let cb: (() => void) | null = null;
  let cleared = 0;
  return {
    setInterval: ((fn: () => void) => { cb = fn; return 1 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval,
    clearInterval: (() => { cleared += 1; cb = null; }) as typeof clearInterval,
    tick: () => cb?.(),
    get cleared() { return cleared; },
    get armed() { return cb !== null; }
  };
}

test("stop() ends polling and suppresses a later onGone", () => {
  let alive = true;
  let gone = 0;
  const t = fakeTimers();
  const stop = watchParent({ pid: 7, isAlive: () => alive, onGone: () => { gone += 1; }, ...t });
  stop();
  expect(t.cleared).toBe(1);
  alive = false;
  t.tick(); // a stale tick after stop
  expect(gone).toBe(0);
});

test("processExists: our own pid yes, an impossible pid no", () => {
  expect(processExists(process.pid)).toBe(true);
  expect(processExists(2 ** 22 - 1)).toBe(false);
});

test("parseParentPid: absent → null, digits → pid, anything else → error", () => {
  expect(parseParentPid(undefined)).toBe(null);
  expect(parseParentPid("123")).toEqual({ pid: 123 });
  expect(parseParentPid("0")).toEqual({ error: '--parent-pid must be a positive integer, got "0"' });
  expect(parseParentPid("abc")).toEqual({ error: '--parent-pid must be a positive integer, got "abc"' });
  expect(parseParentPid("-5")).toEqual({ error: '--parent-pid must be a positive integer, got "-5"' });
});
