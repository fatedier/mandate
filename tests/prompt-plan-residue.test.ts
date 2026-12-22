import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildManagerSystemPrompt } from "../src/server/modules/agent/system-prompt.js";

const worker = readFileSync("src/server/modules/agent/prompts/worker.md", "utf8");
const managers = [buildManagerSystemPrompt(), buildManagerSystemPrompt({ duty: true })];

test("plans keep their states, reporting and confirmation rules in the prompts", () => {
  for (const status of ["`pending`", "`in_progress`", "`done`", "`blocked`"]) expect(worker).toContain(status);
  expect(worker).toContain("update_plan");
  for (const manager of managers) {
    expect(manager).toContain('`workers` (`action: "plan"`, `workerId`)');
    expect(manager).not.toContain("read_plan");
    expect(manager).toContain("includeHistory");
    expect(manager).toContain("[Worker report]");
    expect(manager).toContain("confirmedByUser");
    expect(manager).toContain("`yours: true`");
    expect(manager).toContain("A high-risk step needs the user's word");
  }
});
