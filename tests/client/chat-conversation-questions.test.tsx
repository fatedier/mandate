import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useProjectsStore, type Project } from "@/store/projects";
import { useWakeActivityStore } from "@/store/wake-activity";
import { useVoiceStore } from "@/store/voice";
import type { AgentMessageDto, ManagerThreadDto } from "@shared/api/agents";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import type { OpenQuestion } from "@shared/questions";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settle, typeInto } from "../helpers/mount.js";
import { agentMessage, stub } from "../helpers/typed.js";

afterEach(() => {
  // Unmount before the stores the conversation reads are reset under it.
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  useManagerThreadsStore.setState({ threads: new Map() });
  usePersonalAgentStore.setState({ agent: null });
  useVoiceStore.setState({ voiceMode: false, connectionState: "idle" });
  useProjectsStore.setState({ projects: [] });
  useWakeActivityStore.setState({ activeByWorkerId: new Map() });
});

// The question a manager asked stands where the user answers: above the
// composer of its thread, whatever the conversation has moved on to.

const AT = "2026-01-12T14:00:00.000Z";
const PUSH: OpenQuestion = {
  id: "q_1", askedAt: AT, question: "Push fix/evict-order and open a pull request?",
  options: [{ label: "Push and open the PR", description: "The tests pass." }, { label: "Hold it" }]
};

/** A thread whose manager asked PUSH, as its first page and its list entry say. */
function asked(threadId: string, questions: OpenQuestion[] = [PUSH]): AgentMessageDto[] {
  useManagerThreadsStore.setState({
    threads: new Map([[threadId, stub<ManagerThreadDto>({ id: threadId, title: "Eviction order", running: false, failed: false, stopReason: null, questions, archivedAt: null })]])
  });
  return [
    agentMessage({ id: "u1", threadId, seq: 1, content: { type: "text", text: "Fix the eviction order bug." } }),
    agentMessage({
      id: "a1", threadId, seq: 2, role: "assistant", wakeId: "w1",
      content: { type: "assistant", text: "The fix is in.", toolCalls: [{ toolCallId: "c1", toolName: "ask_user", args: { question: PUSH.question } }] }
    }),
    agentMessage({
      id: "t1", threadId, seq: 3, role: "tool", wakeId: "w1",
      content: { type: "tool_result", toolCallId: "c1", toolName: "ask_user", result: { asked: true, questionId: PUSH.id, question: PUSH.question, options: PUSH.options } }
    })
  ];
}
const page = (threadId: string, messages: AgentMessageDto[]) =>
  ({ thread: { id: threadId }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null });

async function render(scope: AgentChatScope, post: (call: FetchCall) => Response, messages: AgentMessageDto[], opens?: { onOpenWorker: (workerId: string) => void }) {
  const calls = mockFetch((call) => (call.method === "POST" ? post(call) : jsonResponse(page(scope.type === "worker" ? "" : scope.threadId, messages))));
  const { host } = await mountAsync(<MemoryRouter><ChatConversation scope={scope} {...opens} /></MemoryRouter>);
  await settle();
  return { host, posts: () => calls.filter((call) => call.method === "POST") };
}
const slot = (host: ParentNode, name: string) => host.querySelector<HTMLElement>(`[data-slot="${name}"]`);
const options = (host: ParentNode) => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="question-option"]')];

test("the thread's workers at work stand over the question, which stays nearest the composer; a worker's own chat has no strip", async () => {
  // One worker of t_q5, running a turn.
  useProjectsStore.setState({ projects: [stub<Project>({ id: "p1", name: "project-1", tmuxSessionName: "project-1", workers: [stub<Project["workers"][number]>({ id: "f1", name: "evict-order", tmuxWindowName: "evict-order", ownerThreadId: "t_q5" })] })] });
  useWakeActivityStore.setState({ activeByWorkerId: new Map([["f1", { wakeId: "wf1", startedAt: AT }]]) });
  const opened: string[] = [];
  const opens = { onOpenWorker: (workerId: string) => opened.push(workerId) };
  const { host } = await render({ type: "manager", threadId: "t_q5" }, () => jsonResponse({}), asked("t_q5"), opens);
  const strip = slot(host, "worker-strip")!;
  expect(slot(strip, "worker-strip-text")!.textContent).toBe("evict-order · Working…");
  expect(strip.compareDocumentPosition(slot(host, "question-dock")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Its row opens the worker, through the page.
  await act(async () => { slot(strip, "worker-strip-row")!.click(); });
  expect(opened).toStrictEqual(["f1"]);
  // The worker stops while an answer is half typed: the strip goes, the question and its words stay.
  const input = slot(host, "question-input") as HTMLInputElement;
  typeInto(input, "Push it later today.");
  act(() => { useWakeActivityStore.setState({ activeByWorkerId: new Map() }); });
  await settle();
  expect(slot(host, "worker-strip") === null).toBe(true);
  expect(slot(host, "question-input") === input).toBe(true);
  expect(input.value).toBe("Push it later today.");
  runCleanups();
  const worker = await render({ type: "worker", workerId: "f1" }, () => jsonResponse({}), [], opens);
  expect(slot(worker.host, "worker-strip") === null).toBe(true);
});

test("an answer given from the question, once it is taken and the question goes, leaves the focus in the composer", async () => {
  const scope: AgentChatScope = { type: "manager", threadId: "t_q7" };
  const { host } = await render(scope, () => jsonResponse({ threadId: "t_q7", messageId: "m9", wakeId: null }), asked("t_q7"));
  options(host)[0]!.focus();
  await act(async () => { options(host)[0]!.click(); });
  await settle();
  // The thread's event: nothing is open any more.
  act(() => { useManagerThreadsStore.getState().upsert({ ...useManagerThreadsStore.getState().threads.get("t_q7")!, questions: [] }); });
  await settle();
  expect(slot(host, "question-dock") === null).toBe(true);
  expect(document.activeElement === host.querySelector('[data-slot="composer"] textarea')).toBe(true);
});

test("on the agent's page too, a refused answer reads the agent again, and the question goes", async () => {
  const scope: AgentChatScope = { type: "personal", threadId: "t_g6" };
  const messages = asked("t_g6");
  usePersonalAgentStore.setState({ agent: stub<PersonalAgentDto>({ threadId: "t_g6", name: "", voiceConfigured: false, questions: [PUSH] }) });
  const calls = mockFetch((call) => {
    if (call.method === "POST") return jsonResponse({ error: "That question is no longer open." }, 409);
    if (call.url.endsWith("/api/agents/personal")) return jsonResponse({ agent: stub<PersonalAgentDto>({ threadId: "t_g6", name: "", voiceConfigured: false, questions: [] }) });
    return jsonResponse(page("t_g6", messages));
  });
  const { host } = await mountAsync(<MemoryRouter><ChatConversation scope={scope} /></MemoryRouter>);
  await settle();
  await act(async () => { options(host)[0]!.click(); });
  await settle();
  expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/api/agents/personal")).length).toBe(1);
  expect(slot(host, "question-dock") === null).toBe(true);
});

test("Continue under a turn that stopped at its limit is sent as the control's, so the question the turn asked still stands", async () => {
  const scope: AgentChatScope = { type: "manager", threadId: "t_q7" };
  const messages = [
    ...asked("t_q7"),
    agentMessage({
      id: "f1", threadId: "t_q7", seq: 4, role: "system", source: "wake-failure", wakeId: "w1",
      content: { type: "wake_failure", status: "limit_reached", message: null, stepCount: 60 } as never
    })
  ];
  const { host, posts } = await render(scope, () => jsonResponse({ threadId: "t_q7", messageId: "m9", wakeId: "w2" }), messages);
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "Continue")!;
  await act(async () => { button.click(); });
  await settle();
  const body = JSON.parse(String(posts()[0]!.init!.body)) as { content: string; control?: string; answers?: string[] };
  expect([body.content, body.control, body.answers]).toEqual(["Continue", "continue", undefined]);
});


test("a skip refused because the question closed elsewhere says why, and reads the thread again", async () => {
  const scope: AgentChatScope = { type: "manager", threadId: "t_s2" };
  const messages = asked("t_s2");
  const calls = mockFetch((call) => {
    if (call.method === "POST") return jsonResponse({ error: "That question is no longer open." }, 409);
    if (call.url.endsWith("/api/agents/manager/threads")) {
      return jsonResponse({ threads: [stub<ManagerThreadDto>({ id: "t_s2", title: "Eviction order", running: false, failed: false, stopReason: null, questions: [PUSH], archivedAt: null })] });
    }
    return jsonResponse(page("t_s2", messages));
  });
  const { host } = await mountAsync(<MemoryRouter><ChatConversation scope={scope} /></MemoryRouter>);
  await settle();
  await act(async () => { slot(host, "question-skip")!.click(); });
  await settle();
  expect(slot(host, "question-error")!.textContent).toBe("That question is no longer open.");
  expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/api/agents/manager/threads")).length).toBe(1);
});
