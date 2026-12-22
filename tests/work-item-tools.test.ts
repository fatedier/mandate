import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeProjectsSchema } from "../src/server/modules/projects/schema.js";
import { initializeWorkersSchema } from "../src/server/modules/workers/schema.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { initializePlansSchema } from "../src/server/modules/plans/schema.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { buildWorkItemTools } from "../src/server/modules/agent/tools/work-item-tools.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { seedProject } from "./helpers/fixtures.js";
import { stub, toolContext } from "./helpers/typed.js";

function setup() {
  const db = new Database(":memory:");
  initializeProjectsSchema(db);
  initializeWorkersSchema(db);
  initializeAgentSchema(db);
  initializePlansSchema(db);
  const projects = new ProjectsStore(db);
  const workers = new WorkersStore(db);
  const workItems = new WorkItemStore(db);
  const projectId = seedProject(projects, { name: "p", workingDir: "/tmp/p", tmuxSessionName: "p" });
  const workerId = workers.insert({
    projectId, name: "login", mode: "shared-cwd", branch: null, baseRef: null,
    worktreePath: null, tmuxWindowName: "login", ownership: "app"
  });
  const emitted: Array<{ event: string; data: unknown }> = [];
  const sse = stub<AgentSseEmitter>({ emit: (event: string, data: unknown) => { emitted.push({ event, data }); } });
  const plans = new PlanStore(db);
  const tools = buildWorkItemTools({ workStore: workItems, sse, planStore: plans });
  const byName = new Map(tools.map((t) => [t.name, t]));
  // workers.insert auto-creates a bound work item; retrieve it rather than creating a duplicate.
  const seedItem = () => workItems.getByWorker(workerId)!;
  return { workItems, plans, workerId, projectId, sse, emitted, byName: (n: string) => byName.get(n)!, seedItem };
}

const ctx = toolContext({ threadId: "thread-1" });

test("dismiss_work_item returns error for missing item", async () => {
  const { byName } = setup();
  const tool = byName("dismiss_work_item");
  const res = await tool.handler(
    { id: "no-such-item" },
    ctx
  );
  expect((res as any).error).toMatch(/no-such-item/);
});
