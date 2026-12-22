import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { AssistantMessage } from "@/routes/window/chat/AssistantMessage";
import { askOpenKey, type QuestionMarks } from "@/routes/window/chat/ask-lines";
import { toolResultsOf } from "@/routes/window/chat/transcript-rows";
import type { AgentMessage } from "@/store/agent-chat";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

afterEach(() => runCleanups());

// A question that went through is not a tool call to the reader: it is one
// line where it was asked, which says whether it still waits for them.

const at = (second: number) => `2026-01-12T14:00:${String(second).padStart(2, "0")}.000Z`;
const base = { threadId: "thr-1", sourceThreadId: null, source: "user", wakeId: "w1" } as const;
type Call = { id: string; name: string; args?: Record<string, unknown> };
const step = (seq: number, text: string, calls: Call[]): AgentMessage => ({
  ...base, id: `a${seq}`, seq, role: "assistant", createdAt: at(seq),
  content: { type: "assistant", text, toolCalls: calls.map((c) => ({ toolCallId: c.id, toolName: c.name, args: c.args ?? {} })) }
} as AgentMessage);
const answer = (seq: number, callId: string, name: string, result: unknown, isError = false): AgentMessage => ({
  ...base, id: `t${seq}`, seq, role: "tool", createdAt: at(seq),
  content: { type: "tool_result", toolCallId: callId, toolName: name, result, isError }
} as AgentMessage);
const asks = (id: string, question: string): Call => ({ id, name: "questions", args: { action: "ask", question } });
const PUSH = "Push fix/evict-order and open a pull request?";
const none: QuestionMarks = { open: new Set(), withdrawn: new Set(), skipped: new Set() };
function render(messages: AgentMessage[], questions: QuestionMarks | undefined, over: { runTail?: AgentMessage[]; active?: string } = {}) {
  const [message] = messages.filter((m) => m.role === "assistant");
  const { host } = mount(
    <AssistantMessage
      message={message!}
      runTail={over.runTail}
      toolResultsByCallId={toolResultsOf(messages)}
      activeToolCallId={over.active ?? null}
      questions={questions}
    />
  );
  const lines = [...host.querySelectorAll<HTMLElement>('[data-slot="ask-line"]')].map((line) => ({
    state: line.dataset.state,
    label: line.querySelector('[data-slot="ask-line-label"]')!.textContent,
    question: line.querySelector('[data-slot="ask-line-question"]')!.textContent
  }));
  return { host, lines, run: host.querySelector<HTMLElement>('[data-slot="tool-run-line"]')?.textContent ?? null };
}

test("a question that was refused, and one still being asked, stay calls in the run", () => {
  const refused = render([step(1, "", [asks("c1", PUSH)]), answer(2, "c1", "questions", null, true)], none);
  expect(refused.lines).toEqual([]);
  expect(refused.run).toContain("Asked you");
  expect(refused.run).toContain(PUSH);
  const running = render([step(1, "", [asks("c1", PUSH)])], none, { active: "c1" });
  expect(running.lines).toEqual([]);
  expect(running.run).toContain("Asking you");
});

// Once a question is answered (or skipped, or taken back) its line opens in
// place: the whole question as the chat draws it, its suggested answers, and
// the user's own answer marked. One still open stays a plain line: its card
// above the composer shows it whole.

const MD = "Push `fix/evict-order` and open a **pull request**? See [the changelog](https://example.com/changelog).";
const askedWith = (seq: number, callId: string, questionId: string, question: string) =>
  answer(seq, callId, "ask_user", { asked: true, questionId, question, options: [{ label: "Push it", description: "Open the pull request, do not merge" }, { label: "Not yet" }] });
const marks = (over: Partial<QuestionMarks> = {}): QuestionMarks => ({ open: new Set(), withdrawn: new Set(), skipped: new Set(), ...over });
function renderOne(questions: QuestionMarks, over: { expanded?: Set<string>; onChange?: (id: string, open: boolean) => void } = {}) {
  const messages = [step(1, "", [asks("c1", MD)]), askedWith(2, "c1", "q_1", MD)];
  const { host } = mount(
    <MemoryRouter>
      <AssistantMessage
        message={messages[0]!}
        toolResultsByCallId={toolResultsOf(messages)}
        activeToolCallId={null}
        questions={questions}
        {...(over.expanded ? { expandedToolIds: over.expanded } : {})}
        {...(over.onChange ? { onToolExpandedChange: over.onChange } : {})}
      />
    </MemoryRouter>
  );
  const line = host.querySelector<HTMLElement>('[data-slot="ask-line"]')!;
  const toggle = line.querySelector<HTMLButtonElement>("button[aria-expanded]");
  const body = () => line.querySelector<HTMLElement>('[data-slot="ask-line-body"]');
  const options = () => [...line.querySelectorAll<HTMLElement>('[data-slot="ask-line-option"]')].map((o) => [o.textContent, o.dataset.picked === "true"]);
  return { line, toggle, body, options };
}

test("whether the line is open is the transcript's to keep: drawn open from it, and a click asks it to close", async () => {
  const changes: Array<[string, boolean]> = [];
  const { toggle, body } = renderOne(marks(), { expanded: new Set([askOpenKey("q_1")]), onChange: (id, open) => changes.push([id, open]) });
  expect([toggle!.getAttribute("aria-expanded"), body() !== null]).toEqual(["true", true]);
  await act(async () => { toggle!.click(); });
  expect(changes).toStrictEqual([[askOpenKey("q_1"), false]]);
});
