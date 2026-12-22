import { describe, expect, test } from "bun:test";
import { formatUserFacingError } from "../src/client/lib/error-message.js";
import { errorText } from "../src/shared/error-text.js";

test("formatUserFacingError extracts nested provider errors from JSON strings", () => {
  const message = formatUserFacingError(JSON.stringify({
    type: "error",
    sequence_number: 2,
    error: {
      type: "service_unavailable_error",
      code: "server_is_overloaded",
      message: "Our servers are currently overloaded. Please try again later.",
      param: null
    }
  }));

  expect(message).toBe("Our servers are currently overloaded. Please try again later.");
});

describe("errorText", () => {
  // It replaced 46 hand-written `err instanceof Error ? err.message : String(err)`
  // ternaries, so it must answer exactly what they did — including the
  // cases extractErrorMessage would "improve".
  const inline = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const cases: unknown[] = [
    new Error("boom"),
    new Error(""),
    new TypeError("  padded  "),
    new Error('{"error":{"message":"nested"}}'),
    "plain string",
    "first line\n    at stack frame",
    undefined,
    null,
    42,
    { message: "not an Error" }
  ];

  test("matches the inline ternary for every kind of thrown value", () => {
    expect(cases.map((value) => errorText(value))).toEqual(cases.map(inline));
  });
});
