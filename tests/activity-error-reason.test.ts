import { describe, expect, test } from "bun:test";
import { unwrapErrorReason } from "../src/shared/error-reason.js";

/**
 * Wrapped provider failures record "Type validation failed" because the
 * provider returned its error object down the streaming channel and the SDK
 * matched it against the delta schema. The reason a reader needs is inside.
 */
describe("unwrapErrorReason", () => {
  test("takes the provider's message out of a validation wrapper", () => {
    const raw =
      'Type validation failed: Value: {"error":{"message":"litellm.APIError: ' +
      'Our servers are currently overloaded. Please try again later.","type":null,' +
      '"param":null,"code":"500"}}.\nError message: [\n  {\n    "code": "invalid_union"';
    expect(unwrapErrorReason(raw)).toBe(
      "Our servers are currently overloaded. Please try again later. (500)"
    );
  });

  test("blank input never yields a blank label", () => {
    expect(unwrapErrorReason(null)).toBe("(no message)");
    expect(unwrapErrorReason("   ")).toBe("(no message)");
  });

});
