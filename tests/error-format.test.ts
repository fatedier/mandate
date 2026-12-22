import { expect, test } from "bun:test";
import { formatErrorMessage, toUserFacingError } from "../src/server/platform/errors.js";
test("formatErrorMessage falls back to cause when Error message is object placeholder", () => {
  const err = new Error("[object Object]", { cause: { status: 500, body: "upstream failed" } });
  expect(formatErrorMessage(err)).toContain("upstream failed");
});

// A request the provider refused says why, in the provider's own words: a
// general sentence and a guess about images would hide "unsupported image".
test("toUserFacingError: a rejected request carries the provider's own words", () => {
  const wrapped = 'gateway.BadRequestError: UpstreamException - {"error":{"message":"input[3].image[0]: this image is not one of the formats taken: webp, png, jpeg, gif. (request_id: req-0001)","type":"invalid_request_error","param":null,"code":"provider_invalid_request"}}';
  const shown = toUserFacingError(Object.assign(new Error(wrapped), { statusCode: 400 }));
  expect(shown.category).toBe("invalid_request");
  expect(shown.message).toBe("Model provider rejected the request: input[3].image[0]: this image is not one of the formats taken: webp, png, jpeg, gif. (request_id: req-0001) (provider_invalid_request)");
  expect(toUserFacingError(Object.assign(new Error("the model named is not served here"), { statusCode: 400 })).message)
    .toBe("Model provider rejected the request: the model named is not served here.");
});

test("toUserFacingError: a provider's long words are cut; none at all keeps the general sentence", () => {
  const long = toUserFacingError(Object.assign(new Error(`bad field: ${"x".repeat(1000)}`), { statusCode: 400 }));
  expect(long.message.startsWith("Model provider rejected the request: bad field: xxx")).toBe(true);
  expect(long.message.length <= 400).toBe(true);
  expect(toUserFacingError({ statusCode: 400 }, "LLM call failed").message)
    .toBe("Model provider rejected the request. Check the model, provider configuration, or input.");
});

test("an error with no message and nothing a provider said still shows its own fields", () => {
  const odd = Object.assign(new Error(""), { phase: "handshake", attempt: 2 });
  expect(formatErrorMessage(odd)).toBe('{"phase":"handshake","attempt":2}');
});
