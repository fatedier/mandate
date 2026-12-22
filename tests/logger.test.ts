import { expect, test } from "bun:test";
import {
  logError, setLogLevel, setLogStacks
} from "../src/server/platform/logger.js";

test("with stacks on at debug, logError prints a stack, never for known operational errors", () => {
  const originalError = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  setLogLevel("debug");
  setLogStacks(true);
  try {
    logError("test", new Error("The operation timed out."));
    expect(lines).toEqual(["[mandate] test: The operation timed out."]);

    logError("test", new Error("boom"));
    expect(lines.length).toBeGreaterThan(2);
    expect(lines[lines.length - 1] ?? "").toContain("Error: boom");

    lines.length = 0;
    setLogStacks(false);
    logError("test", new Error("boom"));
    expect(lines).toEqual(["[mandate] test: boom"]);
  } finally {
    console.error = originalError;
    setLogLevel("info");
    setLogStacks(false);
  }
});
