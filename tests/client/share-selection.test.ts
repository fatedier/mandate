import { expect, test } from "bun:test";
import type { TranscriptRow } from "@/routes/window/chat/transcript-rows";
import { preselection, rangeBetween, shareableRows } from "@/routes/window/chat/share-selection";
import { agentMessage } from "../helpers/typed.js";

// What can go into a shared image, what is picked when sharing begins at a
// message, and what the image is made of: the user's words and the agent's
// replies, in order, nothing else.

let at = 0;
const time = () => new Date(Date.UTC(2026, 10, 6, 10, 0, at++)).toISOString();
const user = (id: string, text = `Question ${id}`): TranscriptRow => ({ kind: "msg", message: agentMessage({ id, createdAt: time(), content: { type: "text", text } }) });
const reply = (id: string, wakeId: string | null, text = `Reply ${id}`): TranscriptRow => ({
  kind: "msg",
  message: agentMessage({ id, role: "assistant", source: "self", ...(wakeId ? { wakeId } : {}), createdAt: time(), content: { type: "assistant", text } })
});
const notice = (id: string): TranscriptRow => ({ kind: "msg", message: agentMessage({ id, source: "thread-notice", createdAt: time(), content: { type: "text", text: "[Thread notice] done" } }) });
const isUserBubble = (row: TranscriptRow) => row.kind === "pending" || (row.message.role === "user" && row.message.source === "user");
test("a turn nobody asked for (a notice woke it) is picked alone; a question with no answer yet, or a reply outside a turn, alone too", () => {
  const rows = [user("u1"), reply("r1", "wake_1"), notice("n1"), reply("r2a", "wake_2"), reply("r2b", "wake_2"), reply("loose", null), user("u3")];
  const shareable = shareableRows(rows, { isUserBubble, liveWakeIds: new Set() });
  expect([...preselection("r2b", rows, shareable)]).toEqual(["r2a", "r2b"]);
  expect([...preselection("loose", rows, shareable)]).toEqual(["loose"]);
  expect([...preselection("u3", rows, shareable)]).toEqual(["u3"]);
  expect([...preselection("missing", rows, shareable)]).toEqual([]);
});

test("a Shift range runs between the two rows whichever way it was drawn", () => {
  const rows = [user("u1"), reply("r1", "wake_1"), user("u2"), reply("r2", "wake_2")];
  const shareable = shareableRows(rows, { isUserBubble, liveWakeIds: new Set() });
  expect(rangeBetween(shareable, "r1", "r2")).toEqual(["r1", "u2", "r2"]);
  expect(rangeBetween(shareable, "r2", "u1")).toEqual(["u1", "r1", "u2", "r2"]);
  expect(rangeBetween(shareable, "r1", "gone")).toEqual(["gone"]);
});
