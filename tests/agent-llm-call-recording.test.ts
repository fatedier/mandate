import { expect, spyOn, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import type { ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { sanitizeForLlmLog } from "../src/server/modules/activity/llm-call-logging.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { tempDir } from "./helpers/temp.js";
import { onCleanup } from "./helpers/cleanup.js";
import { contentOf } from "./helpers/typed.js";
import { allMessages } from "./helpers/thread-messages.js";
import { testStore } from "./helpers/test-store.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

function fresh() {
  const store = testStore(tempDir("md-llmrec-"));
  onCleanup(() => store.db.close());
  return { store, agentStore: new AgentStore(store.db) };
}

const STUB_PROMPT = () => "system";
const STUB_DISPATCHER: ToolDispatcher = { registry: { tools: {} }, async dispatch() { return { result: {} }; } };

test("sanitizeForLlmLog: redacts view_image payload bytes", () => {
  const imageBase64 = Buffer.from("png-bytes").toString("base64");
  const sanitized = sanitizeForLlmLog({
    output: {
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
    },
    toolResult: {
      type: "content",
      value: [{
        type: "file",
        data: { type: "data", data: imageBase64 },
        mediaType: "image/png",
        filename: "screenshot.png"
      }]
    }
  });

  const text = JSON.stringify(sanitized);
  expect(text).not.toContain(imageBase64);
  expect(text).toContain("[omitted 9 byte image]");
});

test("sanitizeForLlmLog: redacts encrypted reasoning content fields", () => {
  const sanitized = sanitizeForLlmLog({
    messages: [{
      role: "assistant",
      content: [{
        type: "reasoning",
        providerOptions: {
          openai: {
            itemId: "rs_1",
            reasoningEncryptedContent: "encrypted-reasoning-payload"
          }
        }
      }]
    }],
    sdkAssistantMessages: [{
      role: "assistant",
      content: [{
        type: "reasoning",
        providerOptions: {
          openai: {
            encryptedContent: "stored-encrypted-reasoning"
          }
        }
      }]
    }]
  });

  const text = JSON.stringify(sanitized);
  expect(text).not.toContain("encrypted-reasoning-payload");
  expect(text).not.toContain("stored-encrypted-reasoning");
  expect(text).toContain("[omitted encrypted reasoning content");
});

// The record of a call is for reading later. When the database refused it
// (an outside writer holding it), the call itself failed: a reply that had
// come back was thrown away and tried again as if the model had failed.
for (const refused of ["startLlmCall", "finishLlmCall"] as const) {
  test(`recorder: a call whose record the database refuses (${refused}) still delivers its reply`, async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("worker", `wkr-${refused}`);
    const trigger = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "hi" } });
    const refuse = spyOn(store, refused).mockImplementation(() => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    });
    onCleanup(() => refuse.mockRestore());
    const logged = spyOn(console, "error").mockImplementation(() => {});
    onCleanup(() => logged.mockRestore());
    const recorder = new AgentLlmCallRecorder({
      store,
      providerName: "provider-1", provider: "openai-compatible", model: "test-model", baseURL: "http://x", apiMode: "streamText"
    });
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore,
      buildSystemPrompt: STUB_PROMPT,
      toolDispatcherForThread: () => STUB_DISPATCHER,
      llmModel: createMockLLM([{ text: "hello back", finishReason: "stop" }]),
      buildToolScope: MANAGER_SCOPE,
      llmCallRecorder: recorder
    });
    const wakeId = await wakeAndWait(thread.id, "user", trigger.id);
    expect(agentStore.getWakeById(wakeId)?.status).toBe("finished");
    const replies = allMessages(agentStore, thread.id).filter((m) => m.role === "assistant").map((m) => contentOf(m, "assistant").text);
    expect(replies).toStrictEqual(["hello back"]);
    expect(logged.mock.calls.some((call) => String(call[0]).includes("could not be recorded"))).toBe(true);
  });
}


test("a started call that is discarded leaves no row; a finished one is kept", () => {
  const { store } = fresh();
  const recorder = new AgentLlmCallRecorder({
    store,
    providerName: "provider-1", provider: "openai-compatible", api: "chat", model: "test-model", baseURL: "http://x", apiMode: "streamText"
  });
  expect(recorder.modelRef()).toBe("provider-1/test-model");
  const skipped = recorder.startCall({ purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: "thr_1" });
  const finished = recorder.startCall({ purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: "thr_1" });
  recorder.finishCall(finished, { status: "succeeded" });
  recorder.discardCall(skipped);
  recorder.discardCall(finished);
  expect(llmCallDetails(store).map((row) => row.id)).toEqual([finished!]);
});
