import { expect, jest, test } from "bun:test";
import {
  createStreamIdleTimeoutGuard
} from "../src/server/modules/llm/stream-timeout.js";
import { fakeClock } from "./helpers/fake-clock.js";

// A part that arrives after the call ended (the SDK's
// `abort` part comes after its promises reject) must not start the clock again.
test("a cleaned-up idle guard stays stopped: activity after cleanup starts no timer", () => {
  fakeClock();
  const guard = createStreamIdleTimeoutGuard(undefined, 10);
  guard.cleanup();
  guard.markActivity();
  expect(jest.getTimerCount()).toBe(0);
  jest.advanceTimersByTime(20);
  expect(guard.signal.aborted).toBe(false);
});
