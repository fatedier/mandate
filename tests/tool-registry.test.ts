import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { z } from "zod";
import { ToolRegistry, ToolDispatcher } from "../src/server/modules/agent/tool-registry.js";
import { withTempDataDir } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";
test("ToolDispatcher: rejects unknown tool name", async () => {
  const reg = new ToolRegistry();
  const dispatcher = new ToolDispatcher(reg);
  const r = await dispatcher.dispatch(
    { toolCallId: "c1", toolName: "ghost", args: {} },
    { threadId: "t", wakeId: "w", scope: { kind: "manager", managerDir: "", projectWorkingDirs: [] } }
  );
  expect(r.isError).toBe(true);
  expect(r.error!).toMatch(/unknown tool/i);
});

test("ToolDispatcher: persists large text results under Mandate data dir", async () => {
  const { dataDir, restore } = withTempDataDir();
  const reg = new ToolRegistry();
  const large = "x".repeat(70 * 1024);
  reg.register({
    name: "largeText",
    description: "Large text",
    parameters: z.object({}),
    handler: async () => large
  });

  try {
    const dispatcher = new ToolDispatcher(reg);
    const r = await dispatcher.dispatch(
      { toolCallId: "call/1", toolName: "largeText", args: {} },
      toolContext({ threadId: "thread/1", wakeId: "wake/1" })
    );
    const text = r.result as string;
    expect(text).toContain("<persisted-output>");
    expect(text).toContain("Use read with this path");
    expect(text).toContain("filtering or deduplicating with bash");

    const outputPath = text.split("\n").find((line) => line.startsWith(dataDir));
    expect(outputPath).toBeTruthy();
    expect(outputPath).toContain("resources/global/tool-output/thread_1/");
    expect(fs.readFileSync(outputPath!, "utf8")).toBe(large);
  } finally {
    restore();
  }
});
