import { expect, test } from "bun:test";
import { threadChatInSight } from "../../src/client/routes/threads/thread-chat-sight.js";

// Whether a thread page has its own chat on screen: not behind a maximized
// panel, a narrow row's panel side, or a phone's sheet.

const desk = { phone: false, panelOpen: true, maximized: null, narrow: false, narrowView: "chat", sheet: "closed" } as const;

test("on a wide window the chat is in sight beside the panel, or alone; not behind a maximized panel", () => {
  expect(threadChatInSight(desk)).toBe(true);
  expect(threadChatInSight({ ...desk, panelOpen: false })).toBe(true);
  expect(threadChatInSight({ ...desk, maximized: "panel" })).toBe(false);
  // Maximize kept while the panel is closed: the chat has the row.
  expect(threadChatInSight({ ...desk, panelOpen: false, maximized: "panel" })).toBe(true);
});
