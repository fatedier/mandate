import { expect, test } from "bun:test";
import { waitingPlaces, waitingRows, waitingSummary, type WaitingRowFacts } from "../../src/client/lib/waiting-rows.js";
import type { WaitingEntryDto } from "../../src/shared/api/thread-status.js";

const facts: WaitingRowFacts = { agentLabel: "Juno" };

const entry = (fields: Partial<WaitingEntryDto> & Pick<WaitingEntryDto, "kind" | "waiting">): WaitingEntryDto => ({
  key: `${fields.kind}:${fields.threadId ?? fields.workerId ?? "agent"}:${fields.waiting}`,
  threadId: null, threadTitle: null, workerId: null, workerName: null, text: "", place: null, ...fields
});

test("the badges' count and colour: what needs you (a question, or what broke) is urgent; red for what broke; otherwise the accent", () => {
  const rows = waitingRows([
    entry({ kind: "agent", waiting: "input", text: "Now?" }),
    entry({ kind: "thread", waiting: "result", threadId: "t1", threadTitle: "Docs", text: "Done." })
  ], facts);
  expect(waitingSummary(rows)).toEqual({ count: 2, urgent: true, failed: false });
  // The sidebar leaves out the personal agent's own question: its row shows it.
  expect(waitingSummary(rows, { withoutAgent: true })).toEqual({ count: 1, urgent: false, failed: false });
  expect(waitingSummary(waitingRows([entry({ kind: "thread", waiting: "stopped", threadId: "t2", threadTitle: "Loop", text: "x" })], facts)))
    .toEqual({ count: 1, urgent: true, failed: true });
});

test("where rows wait, each place once, with how many", () => {
  const rows = waitingRows([
    entry({ kind: "thread", waiting: "decision", threadId: "t1", threadTitle: "Docs" }),
    entry({ kind: "thread", waiting: "result", threadId: "t2", threadTitle: "Release" }),
    entry({ kind: "question", waiting: "input", threadId: "t2", threadTitle: "Release" })
  ], facts);
  expect(waitingPlaces(rows)).toBe("Docs · Release ×2");
});
