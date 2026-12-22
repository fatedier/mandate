import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { noteWorkerMessageToManager } from "../src/server/runtime/worker-direct-note.js";
import { workerMessageMetadata } from "../src/shared/worker-message.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { recordingInbox } from "./helpers/upward-inbox.js";
import { allMessages } from "./helpers/thread-messages.js";

// What the user tells a worker directly reaches the worker's manager as a
// note: the manager directed the worker and would go on with
// what the user changed unknown to it. A copy, not a request: it wakes
// nobody, lands now when the manager is idle and at its next step when it
// is not, and only once the message is in the worker's conversation.

function setup(prefix: string) {
  const env = freshStoresEnv(prefix);
  const manager = env.agentStore.createManagerThread("Follow-up fix for PR 56");
  const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const workerId = seedWorker(env.workers, projectId, { name: "Follow-up fix: parser fails on empty input", ownerThreadId: manager.id });
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const busy = new Set<string>();
  const { inbox, emitted, wakes } = recordingInbox(env.agentStore, { busy: (threadId) => busy.has(threadId) });
  const deps = { agentStore: env.agentStore, workersStore: env.workers, inbox };
  const say = (text: string, extra: Partial<Extract<AgentMessage["content"], { type: "text" }>> = {}, source: AgentMessage["source"] = "user") =>
    env.agentStore.appendMessage({ threadId: worker.id, role: "user", source, content: { type: "text", text, ...extra } });
  const managerRows = () => allMessages(env.agentStore, manager.id);
  return { env, manager, projectId, workerId, worker, deps, emitted, wakes, busy, say, managerRows };
}

test("through the user's personal agent it says so; attachments are counted, not forwarded; a long message is cut", () => {
  const s = setup("md-direct-note-relay-");
  const image = { type: "image" as const, id: "img_1", name: "probe.png", mediaType: "image/png", data: "", sizeBytes: 10 };
  const long = "Write the load-check counts into the report as well. ".repeat(200);
  noteWorkerMessageToManager(s.deps, s.worker.id, s.say(long, {
    attachments: [image], relay: { by: "personal", spoken: false, handoffId: "hof_1" }
  }));
  const note = s.managerRows()[0]!;
  const text = note.content.type === "text" ? note.content.text : "";
  expect(text.startsWith("The user, through their agent, wrote to your worker \"Follow-up fix: parser fails on empty input\" directly; the worker has the message (with 1 attachment, not forwarded):\n\n")).toBe(true);
  const meta = workerMessageMetadata(note.content)!;
  expect(meta).toMatchObject({ by: "agent", attachments: 1 });
  // The card keeps its own cut; the manager's model gets the one cut, the whole saved.
  expect(meta.text!.length).toBe(4001);
  expect(meta.text!.endsWith("…")).toBe(true);
  const said = long.trim();
  expect(text).toContain(`[Cut: the first 4,000 of ${said.length.toLocaleString("en-US")} characters. The whole text: `);
  expect(text).toContain(`]\n\n${said.slice(0, 4000)}\n\nNo reply is needed.`);
  const file = /The whole text: (\S+)\]/.exec(text)![1]!;
  expect(fs.readFileSync(file, "utf8")).toBe(said);
});

// The copy of the user's words closes the questions its manager had asked
// them (they are the user's answer as far as anyone can tell). They may be
// about something else: the manager is woken once, told so, to judge it and
// ask again if they do not answer.
const ask = (s: ReturnType<typeof setup>, id: string, question: string) => s.env.agentStore.appendMessage({
  threadId: s.manager.id, role: "tool", source: "self",
  content: { type: "tool_result", toolCallId: `call_${id}`, toolName: "ask_user", result: { asked: true, questionId: id, question, options: [] } }
});
const textOf = (message: AgentMessage) => (message.content.type === "text" ? message.content.text : "");
const HEAD = "The user wrote to your worker \"Follow-up fix: parser fails on empty input\" directly; the worker has the message:\n\n";

test("a note leaves the questions the manager asked the user open, reads as any note, and wakes nobody, idle or mid-turn", () => {
  const s = setup("md-direct-note-questions-");
  ask(s, "q_1", "Push fix/evict-order and open a pull request?");
  noteWorkerMessageToManager(s.deps, s.worker.id, s.say("Rename the flag first."));
  expect(textOf(s.managerRows().at(-1)!)).toBe(`${HEAD}Rename the flag first.\n\nNo reply is needed. Take it into account when you next direct this worker.`);
  expect(s.env.agentStore.openQuestions(s.manager.id).map((q) => q.id)).toEqual(["q_1"]);
  // Mid-turn: held for the next step, starting no turn of its own; nothing
  // lands in its conversation or goes out to the page meanwhile.
  s.busy.add(s.manager.id);
  const rows = s.managerRows().map((m) => m.id);
  const sent = s.emitted.length;
  noteWorkerMessageToManager(s.deps, s.worker.id, s.say("And keep the old name as an alias."));
  expect(s.managerRows().map((m) => m.id)).toEqual(rows);
  expect(s.emitted.length).toBe(sent);
  expect(s.env.store.db.prepare("select source, trigger_turn from agent_mailbox where thread_id = ?").all(s.manager.id)).toEqual([{ source: "worker-message", trigger_turn: 0 }]);
  expect(s.env.agentStore.openQuestions(s.manager.id).map((q) => q.id)).toEqual(["q_1"]);
  const wake = s.env.agentStore.createWake({ threadId: s.manager.id, reason: "user", triggerMessageId: null });
  const [drained] = s.env.agentStore.drainMailboxToMessages(s.manager.id, wake.id);
  expect(textOf(drained!)).toBe(`${HEAD}And keep the old name as an alias.\n\nNo reply is needed. Take it into account when you next direct this worker.`);
  expect(drained!.content.type === "text" && drained!.content.metadata?.inbox).toStrictEqual({ kind: "note", key: `worker:${s.workerId}` });
  expect(s.wakes).toStrictEqual([]);
  expect(s.env.agentStore.openQuestions(s.manager.id).map((q) => q.id)).toEqual(["q_1"]);
});
