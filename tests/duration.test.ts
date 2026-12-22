import { expect, test } from "bun:test";
import { parseDurationMs } from "../src/shared/duration-short.js";

test("durations parse the units the alarm tool has always accepted", () => {
  expect(parseDurationMs("30s")).toBe(30_000);
  expect(parseDurationMs("5m")).toBe(300_000);
  expect(parseDurationMs("1d")).toBe(86_400_000);
  expect(parseDurationMs("1.5h")).toBe(5_400_000);
  expect(parseDurationMs("90 minutes")).toBe(5_400_000);
  expect(parseDurationMs("soon")).toBe(null);
});
