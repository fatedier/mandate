import { expect, test } from "bun:test";
import { QuestionAnnouncer } from "@/routes/window/chat/QuestionAnnouncer";
import type { OpenQuestion } from "@shared/questions";
import { mount } from "../helpers/mount.js";

// A question appearing above the composer is said aloud to a screen reader:
// once, when it is new.

const AT = "2026-01-12T14:00:00.000Z";
const TAG: OpenQuestion = { id: "q_2", askedAt: AT, question: "Tag it too?", options: [] };

test("of several new at once, the one asked last is announced, whatever their order in the list", () => {
  const older = { ...TAG, id: "q_a", askedAt: "2026-01-12T14:00:00.000Z", question: "Older?" };
  const newer = { ...TAG, id: "q_b", askedAt: "2026-01-12T15:00:00.000Z", question: "Newer?" };
  const view = mount(<QuestionAnnouncer questions={[newer, older]} />);
  expect(view.host.querySelector('[data-slot="question-announcer"]')!.textContent).toBe("Needs your answer: Newer?");
});
