import { expect, test } from "bun:test";
import { replyTabLabel } from "../../src/client/routes/reply-tabs/reply-tab-label.js";
// A reply opened in the panel draws from the copy its tab keeps, so it shows
// whether or not the chat has the message loaded; its tab is named by the
// reply's first line.

test("a name is cut between whole characters: an emoji or an accented letter at the cut is not split", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const emoji = replyTabLabel(`${"x".repeat(78)}😀 done and more words after it`);
  expect([lone.test(emoji), emoji.endsWith("…"), emoji.length <= 80]).toEqual([false, true, true]);
  // e followed by a combining acute accent: kept together or left out together.
  const accent = replyTabLabel(`${"y".repeat(78)}e\u0301 and more words after it`);
  expect([accent.endsWith("e…"), accent.length <= 80]).toEqual([false, true]);
});
