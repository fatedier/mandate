import { expect, test } from "bun:test";
import { causeForTriggerMessage } from "@/routes/window/chat/chatProvenance";
import { agentMessage } from "../helpers/typed.js";

// A due calendar entry's message wakes the personal agent: its row in the chat
// reads Calendar and the entry's title, its note to be opened.

const due = (text: string) => agentMessage({ role: "user", source: "calendar", content: { type: "text", text } });

test("a late one says when it was due; a title with quotes and parentheses is read whole", () => {
  const message = due('Calendar: "Review (all) "the" schedules" (every Monday 09:00 (America/New_York)) was due at 09:00 and comes late, at 11:12; 2 earlier times were missed too.\nCheck each schedule.');
  const row = causeForTriggerMessage(message, () => null);
  expect([row?.label, row?.detail, row?.facts?.note]).toEqual(["Calendar", 'Review (all) "the" schedules', "Check each schedule."]);
});
