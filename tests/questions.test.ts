import { expect, test } from "bun:test";
import {
  foldQuestions, withoutQueuedAnswers, type OpenQuestion, type QuestionOption, type QuestionRow
} from "../src/shared/questions.js";

/** A conversation's open questions, folded row by row as its readers fold them. */
const openQuestionsOf = (rows: readonly QuestionRow[]): OpenQuestion[] => rows.reduce<OpenQuestion[]>((open, row) => foldQuestions(open, row), []);

const AT = "2026-01-12T14:00:00.000Z";

function asked(id: string, question: string, options: QuestionOption[] = [], over: Record<string, unknown> = {}): QuestionRow {
  return {
    role: "tool", source: "self", createdAt: AT,
    content: { type: "tool_result", toolCallId: `call_${id}`, toolName: "questions", result: { asked: true, questionId: id, question, options }, ...over }
  };
}

const ids = (rows: QuestionRow[]) => openQuestionsOf(rows).map((q) => q.id);

test("a result that is not an accepted question opens nothing", () => {
  expect(ids([asked("q_1", "Push?", [], { isError: true, error: "bad arguments" })])).toStrictEqual([]);
  expect(ids([asked("q_1", "Push?", [], { result: { asked: false, questionId: "q_1", question: "Push?" } })])).toStrictEqual([]);
  expect(ids([asked("q_1", "Push?", [], { result: { asked: true, question: "Push?" } })])).toStrictEqual([]);
  expect(ids([asked("q_1", "Push?", [], { result: "asked: true, questionId: q_1" })])).toStrictEqual([]);
  // Another tool whose result happens to have the shape.
  expect(ids([asked("q_1", "Push?", [], { toolName: "bash" })])).toStrictEqual([]);
  // An option with no label is dropped; the question stands.
  expect(openQuestionsOf([asked("q_1", "Push?", [], { result: { asked: true, questionId: "q_1", question: "Push?", options: [{ description: "x" }, { label: "Yes" }, "No"] } })])[0]!.options).toEqual([{ label: "Yes" }]);
});

test("queued answers close a question before they land", () => {
  const open = openQuestionsOf([asked("q_1", "Push?"), asked("q_2", "Tag?")]);
  // A typed message waits behind the turn: it answers nothing.
  expect(withoutQueuedAnswers(open, [{ answers: [] }]).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  expect(withoutQueuedAnswers(open, [{ answers: [{ id: "q_1", question: "Push?" }] }]).map((q) => q.id)).toEqual(["q_2"]);
  expect(withoutQueuedAnswers(open, []).map((q) => q.id)).toEqual(["q_1", "q_2"]);
});
