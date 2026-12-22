import { expect, test } from "bun:test";
import { WorkerMessageLine } from "@/routes/window/chat/WorkerMessageLine";
import { workerMessageNoteMetadata, workerMessageReplyMetadata, type WorkerReplyOutcome } from "@shared/worker-message";
import type { AgentMessage } from "@/store/agent-chat";
import { mountAsync } from "../helpers/mount.js";

const reply = (text: string): AgentMessage => ({
  id: "m1", threadId: "thr-1", seq: 1, role: "user", source: "worker-message", sourceThreadId: "thr-w", wakeId: null,
  createdAt: "2026-08-02T10:04:05.000Z",
  content: { type: "text", text, metadata: workerMessageReplyMetadata({ workerId: "f1", workerName: "Parser" }) }
} as AgentMessage);

// What the user told a worker, copied to its manager: the reply
// row's shape, its own words. The body is what the user wrote, not the text
// the manager's model reads; through the user's personal agent it says via whom.
const note = (said: string, by: "user" | "agent" = "user"): AgentMessage => ({
  id: "m2", threadId: "thr-1", seq: 2, role: "user", source: "worker-message", sourceThreadId: "thr-w", wakeId: null,
  createdAt: "2026-10-09T10:04:05.000Z",
  content: {
    type: "text",
    text: `The user wrote to your worker "Parser" directly; the worker has the message:\n\n${said}\n\nNo reply is needed. Take it into account when you next direct this worker.`,
    metadata: workerMessageNoteMetadata({ workerId: "f1", workerName: "Parser", by, text: said, attachments: 0 })
  }
} as AgentMessage);

test("a note keeps the user's words as typed, marks and all", async () => {
  const said = "Use `--strict` and **do not** skip the slow cases.";
  const { host } = await mountAsync(<WorkerMessageLine message={note(said)} named={false} />);
  expect(host.querySelector('[data-slot="worker-note-body"]')!.textContent).toBe(said);
  const long = `${said}\nThen report.`;
  const longHost = (await mountAsync(<WorkerMessageLine message={note(long)} named={false} />)).host;
  expect(longHost.querySelector('[data-slot="worker-note-summary"]')!.textContent).toBe(said);
});

// A turn that ended with no words for its manager (it failed, was stopped,
// ran out of steps or budget) was drawn as "Worker replied" over the server's
// sentence. The label now says what happened and the line under it
// is the reason alone; the sentence is for the manager's model.
const ended = (outcome: WorkerReplyOutcome, detail?: string, text = "The worker's turn failed: boom"): AgentMessage => ({
  ...reply(text),
  content: { type: "text", text, metadata: workerMessageReplyMetadata({ workerId: "f1", workerName: "Parser", outcome, detail }) }
} as AgentMessage);
const AUTH = "Model provider authentication failed. Check the provider login or API key.";

for (const row of [
  { outcome: "error" as const, detail: AUTH, label: "Worker failed", reason: AUTH, icon: "lucide-circle-alert" },
  { outcome: "error" as const, detail: undefined, label: "Worker failed", reason: "Its turn ended in an error.", icon: "lucide-circle-alert" },
  { outcome: "canceled" as const, detail: undefined, label: "Worker interrupted", reason: "Its turn was interrupted before it replied.", icon: "lucide-circle-stop" },
  { outcome: "stuck" as const, detail: "read failed 5 times in a row: ENOENT", label: "Worker stopped", reason: "read failed 5 times in a row: ENOENT", icon: "lucide-circle-stop" },
  { outcome: "stuck" as const, detail: undefined, label: "Worker stopped", reason: "The same call kept failing.", icon: "lucide-circle-stop" },
  { outcome: "no_reply" as const, detail: undefined, label: "Worker finished", reason: "Its turn ended without a text reply.", icon: "lucide-message-square" }
]) {
  test(`a turn that ended ${row.outcome}${row.detail ? "" : " (no reason given)"} reads "${row.label}" over the reason alone`, async () => {
    const { host } = await mountAsync(<WorkerMessageLine message={ended(row.outcome, row.detail)} named />);
    const line = host.querySelector('[data-slot="worker-reply"]')!;
    expect(line.getAttribute("data-outcome")).toBe(row.outcome);
    expect(line.firstElementChild!.textContent).toBe(`${row.label}Parser`);
    expect(host.querySelector('[data-slot="worker-reply-body"]')!.textContent).toBe(row.reason);
    expect(line.querySelector("svg")!.getAttribute("class")!.split(/\s+/)).toContain(row.icon);
    // The transcript's ordinary colours: the red is the failed turn's and the worker's card's.
    expect(host.innerHTML).not.toContain("text-destructive");
    expect(host.textContent).not.toContain("Worker replied");
    expect(host.textContent).not.toContain("The worker's turn failed");
  });
}
