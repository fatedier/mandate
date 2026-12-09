import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildManagerSystemPrompt } from "../src/server/modules/agent/system-prompt.js";

const worker = readFileSync("src/server/modules/agent/prompts/worker.md", "utf8");
const managers = [buildManagerSystemPrompt(), buildManagerSystemPrompt({ duty: true })];

test("the prompts speak of the plan and reports, not the retired channels", () => {
  for (const gone of [
    "update_my_work_item", "bindToWorker", "bound canvas", "worker digest", "task_complete", "task_notify_caller", "task_claim",
    "task_list", "task_update", "chat_reply", "kind=completion"
  ]) {
    expect(worker).not.toContain(gone);
    for (const manager of managers) expect(manager).not.toContain(gone);
  }
  expect(worker).toContain("## Your plan");
  for (const status of ["`pending`", "`in_progress`", "`done`", "`blocked`"]) expect(worker).toContain(status);
  expect(worker).toContain("update_plan");
  expect(worker).toContain("the manager is told the\n  moment you write one");
  for (const manager of managers) {
    expect(manager).toContain("read_plan");
    expect(manager).toContain("includeHistory");
    expect(manager).toContain("RECENT PASSIVE UPDATES");
    expect(manager).toContain("[Worker report]");
    expect(manager).toContain("## Threads");
    expect(manager).toContain("confirmedByUser");
    expect(manager).toContain("`yours: true`");
    expect(manager).toContain("A high-risk step needs the user's word");
  }
});
