import { expect, test } from "bun:test";
import { wordKeyBounds } from "../src/server/modules/agent/history-words.js";

// Chat history search reads Chinese by word: unicode61 keeps a run of Han
// characters as one token, so a word inside a clause would be found only when
// it begins the run.

test("a time range becomes rowid bounds: whole seconds, the end second included", () => {
  const second = Date.parse("2026-10-26T10:00:00.000Z") / 1000;
  expect(wordKeyBounds({ since: "2026-10-26T10:00:00.900Z", until: "2026-10-26T10:00:05.100Z" })).toEqual([second * 2 ** 20, (second + 5) * 2 ** 20 + 2 ** 20 - 1]);
  expect(wordKeyBounds({ since: null, until: null })).toEqual([0, Number.MAX_SAFE_INTEGER]);
  expect(Number.isSafeInteger(wordKeyBounds({ since: "2200-01-01T00:00:00.000Z", until: null })[0])).toBe(true);
});
