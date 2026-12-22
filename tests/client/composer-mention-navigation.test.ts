import { expect, test } from "bun:test";
import { mentionDestination } from "@/routes/window/chat/composer-mention-navigation";

test("Juno and a side chat keep their own composers; another page falls back to Juno", () => {
  expect(mentionDestination("/agent", "thr_personal")).toEqual({ href: "/agent", draftKey: "personal:thr_personal", kind: "personal" });
  expect(mentionDestination("/agent/side-chats/thr_side?x=1", "thr_personal")).toEqual({
    href: "/agent/side-chats/thr_side?x=1", draftKey: "side_chat:thr_side", kind: "side_chat"
  });
  expect(mentionDestination("/projects", "thr_personal")).toEqual({ href: "/agent", draftKey: "personal:thr_personal", kind: "personal" });
});
