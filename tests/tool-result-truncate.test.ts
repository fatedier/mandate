import { expect, test } from "bun:test";
import { truncateToolResultContent } from "../src/server/platform/db/tool-result-truncate.js";

const toolResult = (result: unknown) => JSON.stringify({
  type: "tool_result",
  toolCallId: "call_abc123",
  toolName: "bash",
  result
});

test("is idempotent: a truncated result is not truncated again", () => {
  const once = truncateToolResultContent(toolResult("z".repeat(5000)), 2000)!;
  expect(truncateToolResultContent(once, 2000)).toBeNull();
});
