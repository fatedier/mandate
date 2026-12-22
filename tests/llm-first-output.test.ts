import { expect, test } from "bun:test";
import { firstOutputOf } from "../src/server/modules/llm/first-output.js";
// Time to first token for the calls outside the wake loop (the dream, memory
// extraction, a compaction, a seal, a chat judgement, a model search): the
// first part the provider sent, timed from the request, as the wake loop's is.

test("what a call's result or error carries of its first output is read back, and nothing else is", () => {
  expect(firstOutputOf({ text: "ok", firstOutputMs: 900 })).toBe(900);
  expect(firstOutputOf(Object.assign(new Error("dropped"), { firstOutputMs: 40 }))).toBe(40);
  for (const value of [{ firstOutputMs: null }, { firstOutputMs: "900" }, {}, null, undefined, "text"]) expect(firstOutputOf(value)).toBeNull();
});
