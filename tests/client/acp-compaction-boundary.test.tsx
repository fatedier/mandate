import { afterEach, describe, expect, test } from "bun:test";
import { actionableFailureId } from "../../src/client/routes/window/chat/failure-action";
import { isHiddenMessage } from "../../src/client/routes/window/chat/wake-causes";
import { acpCompactionMetadata, formatAcpCompactionText } from "../../src/shared/acp-compaction";
import type { AgentMessage } from "../../src/client/store/agent-chat";
import { runCleanups } from "../helpers/cleanup.js";

function acpCompactionMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  const notice = {
    providerName: "Antigravity",
    model: "gemini-4-neon",
    preset: "agy",
    tokensBefore: 492_000,
    tokensAfter: 94_000,
    extractedThroughSeq: 10
  };
  return {
    id: "m_acp_cmp",
    threadId: "thr_1",
    seq: 11,
    role: "system",
    source: "acp-compaction",
    sourceThreadId: null,
    wakeId: "w1",
    content: {
      type: "text",
      text: formatAcpCompactionText(notice),
      metadata: acpCompactionMetadata(notice)
    },
    createdAt: "2026-12-14T06:00:00.000Z",
    ...overrides
  };
}

describe("ACP CLI compaction transcript notice", () => {
  afterEach(() => {
    runCleanups();
  });

  test("isHiddenMessage keeps system acp-compaction rows visible and actionableFailureId does not let them hide a failure", () => {
    const notice = acpCompactionMessage({ seq: 11 });
    const failure: AgentMessage = {
      id: "m_fail",
      threadId: "thr_1",
      seq: 10,
      role: "system",
      source: "wake-failure",
      sourceThreadId: null,
      wakeId: "w1",
      content: { type: "wake_failure", status: "error", message: "boom", stepCount: 1 },
      createdAt: "2026-12-14T05:59:00.000Z"
    };
    expect(isHiddenMessage(notice)).toBe(false);
    expect(actionableFailureId([failure, notice], false, true)).toBe("m_fail");
  });
});
