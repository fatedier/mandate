import { expect, test } from "bun:test";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
// Settings › Storage shows and saves the chat history limit (the size past
// which the hourly pass shortens long tool outputs, oldest conversations
// first). The rest of the retention block is the file's alone.

const GB = 1024 * 1024 * 1024;

test("a saved limit leaves the rest of the retention block as it was; one under 1 MB, or not a whole number of bytes, is refused", () => {
  const root = { retention: { chatRetentionDays: 30, chatToolResultHeadChars: 3000 } };
  expect(applySettingsConfigPatch(root, { retention: { chatMaxTableBytes: 2 * GB } }).retention).toEqual({ chatRetentionDays: 30, chatToolResultHeadChars: 3000, chatMaxTableBytes: 2 * GB });
  expect(() => applySettingsConfigPatch(root, { retention: { chatMaxTableBytes: 1000 } })).toThrow(/chatMaxTableBytes/);
  expect(() => applySettingsConfigPatch(root, { retention: { chatMaxTableBytes: 1.5 * 1024 * 1024 + 0.5 } })).toThrow(/chatMaxTableBytes/);
  // Only the limit is the page's to change.
  expect(applySettingsConfigPatch(root, { retention: { chatRetentionDays: 1 } }).retention).toEqual(root.retention);
});
