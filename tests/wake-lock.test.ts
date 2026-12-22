import { expect, test } from "bun:test";
import { WakeLock } from "../src/server/modules/agent/wake-lock.js";

test("WakeLock.isHeld: reflects current state", () => {
  const lock = new WakeLock();
  expect(lock.isHeld("t")).toBe(false);
  const r = lock.tryAcquire("t")!;
  expect(lock.isHeld("t")).toBe(true);
  r();
  expect(lock.isHeld("t")).toBe(false);
});
