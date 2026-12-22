import { expect, test } from "bun:test";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedProject } from "./helpers/fixtures.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { MemoryDreamer } from "../src/server/modules/memory/dream.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { GitClient } from "../src/server/platform/git/git.js";

// A dream's steps go to the model as an agent's do: each step's own record
// (its reasoning, kept encrypted) goes back to the model id that wrote it, and
// another model gets the visible step; the provider keeps nothing.

type Call = { toolName: string; args: Record<string, unknown> };
const step = (calls: Call[], extra: Record<string, unknown> = {}) => ({
  toolCalls: calls.map((call, i) => ({ toolCallId: `c${i}`, toolName: call.toolName, args: call.args })),
  finishReason: "tool-calls" as const,
  ...extra
});

type Prompt = Array<{ role: string; content?: unknown; providerOptions?: Record<string, Record<string, unknown>> }>;
const promptOf = (model: ReturnType<typeof createMockLLM>, index: number) => model.streamCalls[index]!.prompt as unknown as Prompt;
const assistantParts = (prompt: Prompt) => prompt
  .filter((message) => message.role === "assistant")
  .flatMap((message) => (Array.isArray(message.content) ? message.content : [])) as Array<{ type: string; providerOptions?: Record<string, Record<string, unknown>>; toolName?: string }>;

/** git as a folder that is no repository answers: a project's dream asks
 *  where the work is, and these tests are about its model calls. */
const NO_REPOSITORY: GitClient = {
  runner: {
    run: async () => ({ status: 128, signal: null, stdout: "", stderr: "fatal: not a git repository" })
  }
};

async function setup() {
  const env = freshStoresEnv("md-dream-replay-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const project1 = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const entry = await memory.remember({ scope: "project", projectId: project1, type: "knowledge", source: "agent", content: "project-1 releases go out on Tuesdays." });
  const base = { db: env.store.db, records: new WorkerRecordStore(env.store.db), memory, agentStore: env.agentStore, projectsStore: env.projects, contextLimitTokens: 200_000, git: NO_REPOSITORY };
  return { env, memory, project1, entry, base };
}

const reread = (id: string): Call => ({ toolName: "read_entry", args: { memoryId: id } });
const brief: Call = { toolName: "write_brief", args: { content: "project-1: releases go out on Tuesdays.", summary: "kept one" } };

test("a dream step sends back the reasoning its model returned on the step before, encrypted content and all", async () => {
  const t = await setup();
  const model = createMockLLM([
    step([reread(t.entry.id)], { reasoning: ["Reading the one memory first."] }),
    step([brief])
  ], { provider: "openai.responses", modelId: "gpt-6.1-sol" });
  const dreamer = new MemoryDreamer({ ...t.base, maxSteps: 2, candidates: [{ model, provider: "openai-compatible", modelName: "openai/gpt-6.1-sol" }] });
  const result = await dreamer.run("manual", { kind: "project", projectId: t.project1 });
  expect(result).toMatchObject({ status: "succeeded" });
  const reasoning = assistantParts(promptOf(model, 1)).filter((part) => part.type === "reasoning");
  expect(reasoning).toHaveLength(1);
  expect(reasoning[0]!.providerOptions?.openai).toMatchObject({ itemId: "rs_mock", reasoningEncryptedContent: "enc-mock" });
});

test("each attempt of a dream step sends its own history: the primary's with its reasoning, the fallback's without", async () => {
  const t = await setup();
  const recorder = (model: string) => new AgentLlmCallRecorder({ store: t.env.store, provider: "openai-compatible", model, baseURL: "", apiMode: "streamText" });
  const primary = createMockLLM([
    step([reread(t.entry.id)], { reasoning: ["Reading the one memory first."] }),
    { error: "The operation timed out." },
    { error: "The operation timed out." }
  ], { provider: "openai.responses", modelId: "gpt-6.1-sol" });
  const fallback = createMockLLM([step([brief])], { provider: "openai.responses", modelId: "gpt-6-luna" });
  const dreamer = new MemoryDreamer({
    ...t.base,
    maxSteps: 2,
    candidates: [
      { model: primary, provider: "openai-compatible", modelName: "openai/gpt-6.1-sol", recorder: recorder("openai/gpt-6.1-sol") },
      { model: fallback, provider: "openai-compatible", modelName: "openai/gpt-6-luna", recorder: recorder("openai/gpt-6-luna") }
    ]
  });
  await dreamer.run("manual", { kind: "project", projectId: t.project1 });
  const sent = [promptOf(primary, 0), promptOf(primary, 1), promptOf(fallback, 0)]
    .map((prompt) => JSON.stringify(prompt).includes("rs_mock"));
  // Step 1; step 2 on the primary (a timeout moves on at once), then on the fallback.
  expect(sent).toEqual([false, true, false]);
  expect((t.env.store.db.prepare("select count(*) as n from llm_calls where purpose = 'memory_dream'").get() as { n: number }).n).toBe(3);
}, 20_000);
