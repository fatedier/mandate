import { expect, test } from "bun:test";
import { formatAgentTime } from "../src/server/platform/time/agent-time.js";

test("formatAgentTime: a time that does not parse gives null", () => {
  expect(formatAgentTime("not a time", "UTC")).toBeNull();
  expect(formatAgentTime(Number.NaN, "UTC")).toBeNull();
});
