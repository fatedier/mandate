import { expect, test } from "bun:test";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import {
  prepareAiSdkMessages
} from "../src/server/modules/agent/wake-message-adapter.js";
import { workerMessageNoteMetadata } from "../src/shared/worker-message.js";
import type { ModelMessage, ToolResultPart } from "ai";

function agentMessage(overrides: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">): AgentMessage {
  return {
    id: overrides.id ?? "msg-1",
    threadId: overrides.threadId ?? "thread-1",
    seq: overrides.seq ?? 1,
    role: overrides.role,
    source: overrides.source ?? "user",
    sourceThreadId: overrides.sourceThreadId ?? null,
    wakeId: overrides.wakeId ?? null,
    content: overrides.content,
    createdAt: overrides.createdAt ?? "2026-05-15T00:00:00.000Z"
  };
}

type ToolOutput = ToolResultPart["output"];

function isOutput<K extends ToolOutput["type"]>(output: ToolOutput, type: K): output is Extract<ToolOutput, { type: K }> {
  return output.type === type;
}

/** The output of a prepared tool message's first result, of the type the
 *  test expects; throws naming what it found otherwise. */
function toolOutputOf<K extends ToolOutput["type"]>(message: ModelMessage | undefined, type: K): Extract<ToolOutput, { type: K }> {
  const part = message?.role === "tool" ? message.content[0] : undefined;
  if (part?.type !== "tool-result") throw new Error(`expected a tool result, got a ${message?.role} message`);
  if (!isOutput(part.output, type)) throw new Error(`expected ${type} output, got ${part.output.type}`);
  return part.output;
}

const viewImageBytesOmitted: { name: string; options: Parameters<typeof prepareAiSdkMessages>[1] }[] = [
  { name: "omits historical view_image bytes when images are disabled", options: { includeImages: false } },
  { name: "omits view_image bytes when tool-result images are disabled", options: { includeImages: true, includeToolResultImages: false } }
];

test.each(viewImageBytesOmitted)("prepareAiSdkMessages: $name", ({ options }) => {
  const imageBase64 = Buffer.from("png-bytes").toString("base64");
  const messages = [
    agentMessage({
      id: "assistant-1",
      role: "assistant",
      content: {
        type: "assistant",
        toolCalls: [{ toolCallId: "call-1", toolName: "view_image", args: { path: "screenshot.png" } }]
      }
    }),
    agentMessage({
      id: "tool-1",
      seq: 2,
      role: "tool",
      content: {
        type: "tool_result",
        toolCallId: "call-1",
        toolName: "view_image",
        result: {
          type: "view_image_result",
          message: "Viewed image: screenshot.png",
          image: {
            type: "image",
            id: "img-1",
            name: "screenshot.png",
            displayPath: "screenshot.png",
            mediaType: "image/png",
            data: imageBase64,
            sizeBytes: 9
          }
        }
      }
    })
  ];

  const output = toolOutputOf(prepareAiSdkMessages(messages, options)[1], "text");
  // Said of an image a read returned, or one an old view_image call did.
  expect(output.value).toBe("[Image omitted because the current model path does not support image tool-result input: screenshot.png image/png 9 bytes]");
  expect(JSON.stringify(output)).not.toContain(imageBase64);
});


test("a pick tells the model which question it answers; a typed message is its words alone", () => {
  const text = (content: Extract<AgentMessage["content"], { type: "text" }>) =>
    (prepareAiSdkMessages([agentMessage({ role: "user", content })], { includeImages: false })[0] as { content: string }).content;
  expect(text({ type: "text", text: "Push now", metadata: { answers: [{ id: "q_1", question: "Push the branch?" }] } }))
    .toBe('[Answer to your question "Push the branch?"]\nPush now');
  expect(text({ type: "text", text: "Yes to both", metadata: { answers: [{ id: "q_1", question: "Push the branch?" }, { id: "q_2", question: "Tag it too?" }] } }))
    .toBe('[Answer to your question "Push the branch?"]\n[Answer to your question "Tag it too?"]\nYes to both');
  expect(text({ type: "text", text: "Push it." })).toBe("Push it.");
  // A question of several lines is named on one, and a long one is cut.
  expect(text({ type: "text", text: "Yes", metadata: { answers: [{ id: "q_1", question: "Push the branch?\n\nIt is rebased." }] } }))
    .toBe('[Answer to your question "Push the branch? It is rebased."]\nYes');
  const long = text({ type: "text", text: "Yes", metadata: { answers: [{ id: "q_1", question: "x".repeat(500) }] } });
  expect(long).toBe(`[Answer to your question "${"x".repeat(199)}…"]\nYes`);
  // A mark whose question's words are missing still says it is an answer.
  expect(text({ type: "text", text: "Yes", metadata: { answers: [{ id: "q_1" }] } })).toBe("[Answer to your question]\nYes");
});

// A message that waited behind the asker's running turn lands after whatever
// the turn did meanwhile. Where that was a new question, the asker reads the
// user's earlier words right after it: it is told they are not its answer.
test("a message written before a question was asked says so to the model, ahead of the user's words", () => {
  const text = (message: Partial<AgentMessage> & Pick<AgentMessage, "content">) =>
    (prepareAiSdkMessages([agentMessage({ role: "user", ...message })], { includeImages: false })[0] as { content: string }).content;
  const before = (questions: Array<{ id: string; question?: string }>) => ({ openWhenWritten: [], writtenBefore: questions });
  expect(text({ content: { type: "text", text: "Yes, go ahead with the rename.", metadata: before([{ id: "q_2", question: "Push to main now?" }]) } }))
    .toBe('[Written before you asked "Push to main now?"; it does not answer that]\nYes, go ahead with the rename.');
  // One line for each question asked since; several lines of a question on one, a long one cut.
  expect(text({ content: { type: "text", text: "Yes", metadata: before([{ id: "q_2", question: "Push to main now?\n\nIt is rebased." }, { id: "q_3", question: "x".repeat(500) }]) } }))
    .toBe(`[Written before you asked "Push to main now? It is rebased."; it does not answer that]\n[Written before you asked "${"x".repeat(199)}…"; it does not answer that]\nYes`);
  // The note of what the user told a worker is read the same way.
  const note = text({
    source: "worker-message",
    content: { type: "text", text: "The user wrote to your worker…", metadata: { ...workerMessageNoteMetadata({ workerId: "f1", workerName: "evict", by: "user", text: "Rename it.", attachments: 0 }), ...before([{ id: "q_2", question: "Push to main now?" }]) } }
  });
  expect(note).toBe('[Written before you asked "Push to main now?"; it does not answer that]\nThe user wrote to your worker…');
  // Nothing asked since, or a mark that names no question's words: the message is its words alone.
  expect(text({ content: { type: "text", text: "Yes", metadata: { openWhenWritten: ["q_1"] } } })).toBe("Yes");
  expect(text({ content: { type: "text", text: "Yes", metadata: before([{ id: "q_2" }]) } })).toBe("Yes");
});

test("relayed user messages with image attachments preserve the via-personal-agent prefix", () => {
  const imageBase64 = Buffer.from("png-bytes").toString("base64");
  const prepared = prepareAiSdkMessages(
    [
      agentMessage({
        role: "user",
        content: {
          type: "text",
          text: "Please check this screenshot.",
          relay: { by: "personal", spoken: false, handoffId: "ho_1", name: "Juno" },
          attachments: [
            {
              type: "image",
              id: "img-relay-1",
              name: "shot.png",
              mediaType: "image/png",
              data: imageBase64,
              sizeBytes: 9
            }
          ]
        }
      })
    ],
    { includeImages: true }
  );
  const first = prepared[0];
  expect(first?.role).toBe("user");
  const parts = Array.isArray(first?.content) ? first.content : [];
  const textPart = parts.find((p): p is { type: "text"; text: string } => p.type === "text");
  expect(textPart?.text).toBe("[via Juno, the user's personal agent]\nPlease check this screenshot.");
});
