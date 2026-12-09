import { expect, test } from "bun:test";
import { z } from "zod";
import type { ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import { reviewLookupTools } from "../src/server/modules/skills/skill-review-tools.js";
import { memoryParams } from "../src/server/modules/memory/tools/memory-schema.js";

const tool = (name: string, parameters: z.ZodTypeAny, seen: unknown[] = []): ToolDefinition =>
  ({ name, description: name, parameters, handler: async (args: unknown) => { seen.push(args); return { ok: true }; } }) as unknown as ToolDefinition;

test("the review searches the user's preferences in every project: project is dropped on search, kept on read, and writes are refused", async () => {
  const seen: unknown[] = [];
  const tools = reviewLookupTools({
    memoryTools: [tool("memory", memoryParams, seen)],
    historyTools: []
  });
  const memory = tools.find((t) => t.name === "memory")!;
  const json = z.toJSONSchema(memory.parameters) as { properties?: { action?: { enum?: string[] } } };
  expect(json.properties?.action?.enum).toEqual(["search", "read"]);

  await memory.handler({ action: "search", query: "a step", project: "another" } as never, {} as never);
  expect(seen).toEqual([{ action: "search", query: "a step" }]);

  await memory.handler({ action: "read", target: "project", project: "another" } as never, {} as never);
  expect(seen).toEqual([
    { action: "search", query: "a step" },
    { action: "read", target: "project", project: "another" }
  ]);

  expect(() => memory.handler({ action: "remember", scope: "user", type: "preference", content: "x" } as never, {} as never))
    .toThrow("not permitted for skill review memory lookup");
});

test("the review reads memories and the chat history, and nothing else", () => {
  const names = reviewLookupTools({
    memoryTools: [tool("memory", memoryParams), tool("other_write", z.object({}))],
    historyTools: [tool("chat_history", z.object({}))]
  }).map((t) => t.name);
  expect(names.sort()).toEqual(["chat_history", "memory"]);
});
