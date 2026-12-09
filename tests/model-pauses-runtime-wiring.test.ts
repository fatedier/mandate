import { expect, test } from "bun:test";
import { loadConfig } from "../src/server/config.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { onCleanup } from "./helpers/cleanup.js";

// The server's one pause record, as the runtime holds it.

function paused(ref: string) {
  const record = new ModelPauses();
  for (let i = 0; i < 3; i++) record.end(ref, null, { error: new Error("The operation timed out.") });
  return record;
}

test("saving Settings ends every pause: the runtime's config reload clears the record", () => {
  const env = freshStoresEnv("md-pauses-reload-");
  const record = paused("main/gpt-5.5");
  const runtime = testAgentRuntime(env, { modelPauses: record });
  onCleanup(() => runtime.dispose());
  expect(record.blockedUntil("main/gpt-5.5")).not.toBe(null);
  runtime.reloadConfig(loadConfig(env.dir));
  expect(record.blockedUntil("main/gpt-5.5")).toBe(null);
});

test("the thread's model menu reads the same record", () => {
  const env = freshStoresEnv("md-pauses-menu-");
  const record = new ModelPauses();
  const runtime = testAgentRuntime(env, { modelPauses: record });
  onCleanup(() => runtime.dispose());
  const thread = env.agentStore.createManagerThread("Release");
  const routeModel = runtime.threadModels.state(thread.id)!.default.ref;
  for (let i = 0; i < 3; i++) record.end(routeModel, null, { error: new Error("The operation timed out.") });
  expect(runtime.threadModels.state(thread.id)!.default.pausedUntil).toBe(new Date(record.pausedUntil(routeModel)!).toISOString());
});
