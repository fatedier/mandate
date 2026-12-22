import { expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import { AssistantMessage } from "../src/client/routes/window/chat/AssistantMessage.js";
import type { AgentMessage } from "../src/client/store/agent-chat.js";
import type { ToolResultSpec } from "../src/client/routes/window/chat/tool-run-summary.js";
import { mountAsync } from "./helpers/mount.js";

test("AssistantMessage renders a canvas reference from the canvas tool's publish, not from its create", async () => {
  const message: AgentMessage = {
    id: "msg-3",
    threadId: "thread-1",
    seq: 3,
    role: "assistant",
    source: "manager",
    sourceThreadId: null,
    wakeId: "wake-1",
    content: {
      type: "assistant",
      text: "I made two canvases.",
      toolCalls: [
        { toolCallId: "call-create", toolName: "canvas", args: { action: "create", title: "Draft canvas" } },
        { toolCallId: "call-publish", toolName: "canvas", args: { action: "publish", canvasId: "canvas-2" } }
      ]
    },
    createdAt: new Date().toISOString()
  };
  const toolResultsByCallId = new Map<string, ToolResultSpec>([
    ["call-create", { result: { ok: true, canvasId: "canvas-1", title: "Draft canvas", path: "/canvas/canvas-1" } }],
    ["call-publish", { result: { ok: true, canvasId: "canvas-2", title: "Implementation plan", path: "/canvas/canvas-2" } }]
  ]);

  const { host: container } = await mountAsync(
    <MemoryRouter>
      <AssistantMessage message={message} toolResultsByCallId={toolResultsByCallId} activeToolCallId={null} />
    </MemoryRouter>
  );

  const labels = [...container.getElementsByTagName("button")].map((button) => button.getAttribute("aria-label"));
  expect(labels).toContain("Open canvas: Implementation plan");
  expect(labels).not.toContain("Open canvas: Draft canvas");
});
