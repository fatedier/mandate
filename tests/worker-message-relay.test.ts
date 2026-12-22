import { expect, test } from "bun:test";
import {
  workerMessageMetadata,
  workerMessageRequestMetadata,
  type WorkerReplyOutcome
} from "../src/shared/worker-message.js";
import type { AgentWakeStatus } from "../src/shared/api/agents.js";
import { relayWorkerMessageReply } from "../src/server/runtime/worker-message-relay.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { recordingInbox } from "./helpers/upward-inbox.js";
test("a recovered Worker still replies to the caller of the interrupted wake", () => {
  const env = freshStoresEnv("md-worker-recovery-relay-");
  const projectId = seedProject(env.projects);
  const workerId = seedWorker(env.workers, projectId);
  const caller = env.agentStore.getOrCreateThread("manager", null);
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const original = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
  env.agentStore.enqueueMailboxMessage({ threadId: worker.id, role: "user", source: "manager",
    sourceThreadId: caller.id, content: { type: "text", text: "Check progress.", metadata: workerMessageRequestMetadata() } });
  env.agentStore.drainMailboxToMessages(worker.id, original.id);
  env.agentStore.recoverInterruptedWakes("restart");
  const recovered = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
  env.agentStore.drainMailboxToMessages(worker.id, recovered.id);
  env.agentStore.appendMessage({ threadId: worker.id, role: "assistant", source: "self", wakeId: recovered.id,
    content: { type: "assistant", text: "The build completed before the restart." } });
  env.agentStore.finishWake(recovered.id, "finished");
  const replies = relayWorkerMessageReply({ agentStore: env.agentStore, workersStore: env.workers,
    inbox: recordingInbox(env.agentStore).inbox }, { threadId: worker.id, wakeId: recovered.id, status: "finished" });
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ threadId: caller.id, content: { text: "The build completed before the restart." } });
});

// A turn that ends with no words for its manager still answers it: a
// sentence the manager's model reads, and what happened stored beside it for
// the thread to draw ("Worker failed", not "Worker replied").
const ENDINGS: Array<{ status: Exclude<AgentWakeStatus, "running">; error: string | null; text: string; meta: { outcome: WorkerReplyOutcome; detail?: string } }> = [
  { status: "error", error: "Model provider authentication failed.", text: "The worker's turn failed: Model provider authentication failed.", meta: { outcome: "error", detail: "Model provider authentication failed." } },
  { status: "error", error: null, text: "The worker's turn failed: unknown error", meta: { outcome: "error" } },
  { status: "canceled", error: null, text: "The worker's turn was stopped before it replied.", meta: { outcome: "canceled" } },
  { status: "stuck", error: "read failed 5 times in a row: ENOENT", text: "The worker stopped: read failed 5 times in a row: ENOENT", meta: { outcome: "stuck", detail: "read failed 5 times in a row: ENOENT" } },
  { status: "stuck", error: null, text: "The worker stopped: the same call kept failing", meta: { outcome: "stuck" } },
  { status: "finished", error: null, text: "The worker finished its turn without a text reply.", meta: { outcome: "no_reply" } }
];
for (const stop of ENDINGS) {
  test(`a turn that ends ${stop.status}${stop.error ? "" : " (no message)"} with no text reply tells the caller what happened`, () => {
    const env = freshStoresEnv("md-worker-message-stop-");
    const projectId = seedProject(env.projects, { name: "Project" });
    const workerId = seedWorker(env.workers, projectId, { name: "Worker" });
    const callerThread = env.agentStore.getOrCreateThread("manager", null);
    const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
    const workerWake = env.agentStore.createWake({ threadId: workerThread.id, reason: "user", triggerMessageId: null });
    env.agentStore.enqueueMailboxMessage({
      threadId: workerThread.id, role: "user", source: "manager", sourceThreadId: callerThread.id,
      content: { type: "text", text: "Status?", metadata: workerMessageRequestMetadata() }
    });
    env.agentStore.drainMailboxToMessages(workerThread.id, workerWake.id);
    env.agentStore.finishWake(workerWake.id, stop.status, stop.error);
    const replies = relayWorkerMessageReply(
      { agentStore: env.agentStore, workersStore: env.workers, inbox: recordingInbox(env.agentStore).inbox },
      { threadId: workerThread.id, wakeId: workerWake.id, status: stop.status }
    );
    expect(replies.map((reply) => reply.content)).toMatchObject([{ type: "text", text: stop.text }]);
    expect(workerMessageMetadata(replies[0]!.content)).toEqual({ direction: "reply", workerId: workerId, workerName: "Worker", ...stop.meta });
  });
}
