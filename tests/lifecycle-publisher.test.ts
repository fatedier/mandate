import { expect, test } from "bun:test";
import { publishTo } from "../src/server/runtime/events.js";
test("a receiver that fails is logged, and the code that published goes on", () => {
  const originalError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const publish = publishTo(() => { throw new Error("boom"); });
    expect(() => publish({ type: "paneCreated", data: { paneId: "%1" } })).not.toThrow();
    expect(errors.length).toBe(1);
  } finally {
    console.error = originalError;
  }
});
