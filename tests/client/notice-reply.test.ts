import { expect, test } from "bun:test";
import type { AgentMessage } from "@/store/agent-chat";
import { handoffIdsOf } from "@/routes/personal/handoff-tools";
import { noticeReplyOf } from "@/routes/personal/notice-reply";
import { type PersonalHandoffDto } from "@shared/api/personal-agent";
import { threadNoticeMetadata } from "@shared/thread-notice";

const handoff = (over: Partial<PersonalHandoffDto>): PersonalHandoffDto => ({
  id: "hof_1", kind: "thread", state: "replied", text: "Look into it.", spoken: false, workerId: null, workerName: null,
  ownerThreadTitle: null, threadId: "thr_1", threadTitle: "Search timeout", newThreadTitle: null, reply: null, reason: null,
  stop: "stopped", createdAt: "2026-01-12T14:00:00.000Z", updatedAt: "2026-01-12T14:32:00.000Z", repliedAt: "2026-01-12T14:32:00.000Z", ...over
});
const held = (...rows: PersonalHandoffDto[]) => new Map(rows.map((h) => [h.id, h]));

test("a wait that failed says why when nothing was said, and what was said when something was", () => {
  const failed = handoff({ state: "failed", stop: "failed", reply: null, reason: "It failed." });
  expect(noticeReplyOf(["hof_1"], held(failed))).toEqual({ state: "silent", reason: "It failed.", at: "2026-01-12T14:32:00.000Z" });
  expect(noticeReplyOf(["hof_1"], held({ ...failed, reply: "The build broke on line 12." }))).toEqual({ state: "said", text: "The build broke on line 12.", at: "2026-01-12T14:32:00.000Z" });
});

test("the page reads the records its notices name, beside its cards'", () => {
  const notice = (seq: number, handoffIds: string[]) => ({
    id: `n${seq}`, threadId: "thr_g", seq, role: "user", source: "thread-notice", sourceThreadId: "thr_1", wakeId: null, createdAt: "2026-01-12T14:32:00.000Z",
    content: { type: "text", text: "[Thread notice] …", metadata: threadNoticeMetadata({ handoffIds, kind: "thread", targetThreadId: "thr_1", workerId: null, title: "Search timeout", stop: "stopped", reason: null }) }
  }) as unknown as AgentMessage;
  const call = {
    id: "m1", threadId: "thr_g", seq: 1, role: "assistant", source: "self", sourceThreadId: null, wakeId: "w", createdAt: "2026-01-12T14:00:00.000Z",
    content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "c1", toolName: "threads", args: { action: "send" } }] }
  } as unknown as AgentMessage;
  const result = {
    id: "m2", threadId: "thr_g", seq: 2, role: "tool", source: "self", sourceThreadId: null, wakeId: "w", createdAt: "2026-01-12T14:00:00.000Z",
    content: { type: "tool_result", toolCallId: "c1", toolName: "threads", result: { handoff: { id: "hof_card" } } }
  } as unknown as AgentMessage;
  // A notice whose card is on a page not loaded yet still has its record read.
  expect(handoffIdsOf([notice(3, ["hof_old", "hof_older"])])).toEqual(["hof_old", "hof_older"]);
  expect(handoffIdsOf([call, result, notice(3, ["hof_card", "hof_other"])])).toEqual(["hof_card", "hof_other"]);
  // Words that only look like a notice name no record.
  const plain = { ...notice(4, ["hof_x"]), source: "user", content: { type: "text", text: "[Thread notice] …" } } as unknown as AgentMessage;
  expect(handoffIdsOf([plain])).toEqual([]);
});
