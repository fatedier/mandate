import { expect, test } from "bun:test";
import { mentionDestination } from "@/routes/window/chat/composer-mention-navigation";

// A canvas on its own page has no composer beside it. Mention goes back to
// the conversation the reader came from, or to Juno when there was none.
test("a standalone canvas returns to the manager conversation, not a worker's view", () => {
  expect(mentionDestination("/threads/thr_m?worker=wkr_1&tab=canvases", "thr_personal")).toEqual({
    href: "/threads/thr_m", draftKey: "manager:thr_m", kind: "manager"
  });
});

test("Juno and a side chat keep their own composers; another page falls back to Juno", () => {
  expect(mentionDestination("/agent", "thr_personal")).toEqual({ href: "/agent", draftKey: "personal:thr_personal", kind: "personal" });
  expect(mentionDestination("/agent/side-chats/thr_side?x=1", "thr_personal")).toEqual({
    href: "/agent/side-chats/thr_side?x=1", draftKey: "side_chat:thr_side", kind: "side_chat"
  });
  expect(mentionDestination("/projects", "thr_personal")).toEqual({ href: "/agent", draftKey: "personal:thr_personal", kind: "personal" });
});

test("a manager destination does not depend on Juno's thread being loaded", () => {
  expect(mentionDestination("/threads/thr_m?worker=wkr_1", null)).toEqual({
    href: "/threads/thr_m", draftKey: "manager:thr_m", kind: "manager"
  });
});

test("with no conversation to return to and no Juno thread, there is no destination", () => {
  expect(mentionDestination("/projects", null)).toBeNull();
  expect(mentionDestination("/agent", null)).toBeNull();
});
