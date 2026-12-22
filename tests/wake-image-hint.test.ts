import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { tempDir } from "./helpers/temp.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { allMessages } from "./helpers/thread-messages.js";
import { testStore } from "./helpers/test-store.js";

// A request rejection on a prompt that carried images may be the model refusing
// them: the failure says which setting turns image input off. Nothing is
// learned.

const HINT = "turn off its Image input in Settings → Providers";

async function failingWake(opts: { image: boolean; error: Error }) {
  const store = testStore(tempDir("md-image-hint-"));
  const agentStore = new AgentStore(store.db);
  try {
    const thread = agentStore.getOrCreateThread("worker", "wkr-hint");
    const ask = agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "user",
      content: {
        type: "text", text: "look",
        ...(opts.image ? { attachments: [{ type: "image", id: "img-1", name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=", sizeBytes: 8 }] } : {})
      }
    });
    // The summary-free retry consumes a second turn; give it the same failure.
    const llm = createMockLLM([{ error: opts.error }, { error: opts.error }, { error: opts.error }], { provider: "openai.responses", modelId: "deepseek/deepseek-v4-pro" });
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore,
      llmModel: llm,
      llmForThread: () => ({ model: llm, candidates: [{ model: llm, meta: { provider: "openai-compatible", model: "deepseek/deepseek-v4-pro", baseURL: "https://proxy.example/v1" } }] })
    });
    await wakeAndWait(thread.id, "user", ask.id);
    const row = allMessages(agentStore, thread.id).find((m) => m.content.type === "wake_failure")!;
    return (row.content as { message: string | null }).message ?? "";
  } finally {
    store.db.close();
  }
}

const rejected = () => Object.assign(new Error("unknown variant `image_url`, expected `text`"), { statusCode: 400 });

test("an image turn that fails another way (auth) shows no hint", async () => {
  const unauthorized = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  expect(await failingWake({ image: true, error: unauthorized })).not.toContain(HINT);
});

function imageThread(agentStore: AgentStore) {
  const thread = agentStore.getOrCreateThread("worker", `wkr-${Math.random().toString(36).slice(2)}`);
  const ask = agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user",
    content: { type: "text", text: "look", attachments: [{ type: "image", id: "img-1", name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=", sizeBytes: 8 }] }
  });
  return { thread, ask };
}
const meta = (model: string): WakeLlmCandidate["meta"] => ({ provider: "openai-compatible", model, baseURL: "https://proxy.example/v1" });

test("the hint names the model whose request was rejected, not the primary", async () => {
  const store = testStore(tempDir("md-image-hint-fallback-"));
  const agentStore = new AgentStore(store.db);
  try {
    const { thread, ask } = imageThread(agentStore);
    const unauthorized = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    const primary = createMockLLM([{ error: unauthorized }, { error: unauthorized }], { provider: "openai.responses", modelId: "primary-vision" });
    const fallback = createMockLLM([{ error: rejected() }, { error: rejected() }], { provider: "openai.responses", modelId: "fallback-text-only" });
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore,
      llmModel: primary,
      llmForThread: () => ({ model: primary, candidates: [{ model: primary, meta: meta("primary-vision") }, { model: fallback, meta: meta("fallback-text-only") }] })
    });
    await wakeAndWait(thread.id, "user", ask.id);
    const message = (allMessages(agentStore, thread.id).find((m) => m.content.type === "wake_failure")!.content as { message: string }).message;
    expect([message.includes("If fallback-text-only doesn't take images"), message.includes("primary-vision")]).toEqual([true, false]);
  } finally {
    store.db.close();
  }
});
