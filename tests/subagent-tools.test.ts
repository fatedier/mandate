import { expect, test } from "bun:test";
import { z } from "zod";
import { buildPersonalSubagentTool, buildSubagentTools } from "../src/server/modules/agent/tools/subagent-tools.js";
import type { SubagentService } from "../src/server/runtime/subagents.js";
import type { BackgroundTaskDto } from "../src/shared/api-contracts.js";
import { toolContext } from "./helpers/typed.js";
import type { TaskListItem } from "../src/server/runtime/task-list.js";

// The two tools as the model reads them, word for word, and what each hands
// the service and says back.

function taskDto(fields: Partial<BackgroundTaskDto> = {}): BackgroundTaskDto {
  return {
    id: "task_1", kind: "subagent", parentThreadId: "thr_test", childThreadId: "thr_child", type: "general",
    title: "Find the retry call sites", status: "running", stoppedBy: null, error: null,
    createdAt: "2000-01-01T00:00:00.000Z", startedAt: "2000-01-01T00:00:00.000Z", finishedAt: null, seq: 1, exitCode: null, command: null, outputPath: null,
    ...fields
  };
}

function tools(options: { status?: "started" | "queued"; stopped?: BackgroundTaskDto | null; subagentThreads?: string[]; commandIds?: string[]; listed?: TaskListItem[] } = {}) {
  const started: Array<Parameters<SubagentService["start"]>[0]> = [];
  const stops: Array<Parameters<SubagentService["stop"]>> = [];
  const commandStops: Array<[string, string, string | undefined]> = [];
  const listedFor: string[] = [];
  const [subagent, stopTask, listTasks, ...others] = buildSubagentTools({
    commands: {
      stop: (taskId, by, requesterThreadId) => {
        commandStops.push([taskId, by, requesterThreadId]);
        return taskDto({ id: taskId, kind: "command", childThreadId: null, title: "Run the e2e suite", command: "make e2e", outputPath: "/out/x.log" });
      }
    },
    kindOf: (taskId) => ((options.commandIds ?? []).includes(taskId) ? "command" : "subagent"),
    listTasks: (threadId) => { listedFor.push(threadId); return options.listed ?? []; },
    service: {
      start: (input) => {
        started.push(input);
        return { task: taskDto({ title: input.title }), status: options.status ?? "started" };
      },
      stop: (...args) => {
        stops.push(args);
        return options.stopped === undefined ? taskDto() : options.stopped;
      }
    },
    isSubagentThread: (threadId) => (options.subagentThreads ?? []).includes(threadId)
  });
  return { subagent: subagent!, stopTask: stopTask!, listTasks: listTasks!, others, started, stops, commandStops, listedFor };
}

const UNTIL_IT_ARRIVES = "Until then you know nothing of what it did: do not report, assume or predict it. Carry on with other work or answer the user meanwhile, and do not work on the same files or the same question yourself.";

test("with six of this conversation's running it is queued, and the model is told it starts by itself", async () => {
  const t = tools({ status: "queued" });
  expect(await t.subagent.handler({ title: "Map the cache layer", task: "Map it." }, toolContext())).toEqual({
    taskId: "task_1",
    status: "queued",
    message: `Queued the subagent “Map the cache layer”: 6 of this conversation's subagents are already running, and it starts by itself when one of them finishes. Its result arrives as a message in this conversation. ${UNTIL_IT_ARRIVES}`
  });
});

test("a subagent cannot start one, and an empty task is refused; neither starts anything", async () => {
  const t = tools({ subagentThreads: ["thr_child"] });
  expect(await t.subagent.handler({ title: "Nested", task: "Do it." }, toolContext({ threadId: "thr_child" })))
    .toEqual({ error: "A subagent cannot start another subagent. Do the job yourself." });
  expect(await t.subagent.handler({ title: "Empty", task: " \n " }, toolContext()))
    .toEqual({ error: "Write the task: the subagent sees nothing else." });
  expect(t.started).toStrictEqual([]);
});

test("a task of another conversation, or one already ended, is not this conversation's to stop", async () => {
  const t = tools({ stopped: null });
  expect(await t.stopTask.handler({ taskId: "task_9" }, toolContext())).toEqual({ error: "No running task task_9 of this conversation." });
});

const PAGE_TYPE_TEXT =
  "`type`: `general` (default) or `page` (updates your page only; sees page rules, not chat; runs serially; wakes you if started while answering the user or on failure, otherwise arrives as a note).";

function personalTool(status: "started" | "queued" = "started", answering = false) {
  const started: Array<Parameters<SubagentService["start"]>[0]> = [];
  const tool = buildPersonalSubagentTool({
    service: {
      start: (input) => { started.push(input); return { task: taskDto({ title: input.title, type: input.type ?? "general" }), status }; },
      stop: () => null
    },
    isSubagentThread: (threadId) => threadId === "thr_child",
    answeringUser: () => answering
  });
  return { tool, started };
}

test("The personal agent's subagent tool offers the page type, word for word; managers' and workers' tools are unchanged", async () => {
  const { subagent: managers } = tools();
  const { tool, started } = personalTool();
  expect(tool.name).toBe("subagent");
  expect(tool.description).toBe(`${managers.description}\n\n${PAGE_TYPE_TEXT}`);
  const params = z.toJSONSchema(tool.parameters) as { properties: Record<string, { description?: string; enum?: string[] }>; required?: string[] };
  expect(params.properties.type).toMatchObject({ enum: ["general", "page"], description: "'general' (the default) for a job as described above; 'page' for a change to your page." });
  expect(params.required).toEqual(["title", "task"]);
  // A manager's and a worker's: no type, and one given is dropped.
  const managerParams = z.toJSONSchema(managers.parameters) as { properties: Record<string, unknown> };
  expect(Object.keys(managerParams.properties)).toEqual(["title", "task"]);
  expect(managers.parameters.parse({ title: "A", task: "B", type: "page" })).toEqual({ title: "A", task: "B" });

  // A general job reads as a manager's does; a page one started on its own
  // says its result is a quiet note unless it fails.
  expect(await tool.handler({ title: "Look it up", task: "Look it up." }, toolContext({ threadId: "thr_g" }))).toEqual({
    taskId: "task_1", status: "started",
    message: `Started the subagent “Look it up”. Its result arrives as a message in this conversation when it finishes. ${UNTIL_IT_ARRIVES}`
  });
  expect(await tool.handler({ title: "Put  usage\nfirst", task: " Move the usage chart to the top. ", type: "page" }, toolContext({ threadId: "thr_g" }))).toEqual({
    taskId: "task_1", status: "started",
    message: "Started the page subagent “Put usage first”. Its result reaches you as a note on your next turn; it wakes you only if it fails. Until then do not edit page/ yourself."
  });
  expect(started).toStrictEqual([
    { parentThreadId: "thr_g", title: "Look it up", task: "Look it up." },
    { parentThreadId: "thr_g", title: "Put usage first", task: "Move the usage chart to the top.", type: "page", wakeWhenDone: false }
  ]);
  const queued = personalTool("queued");
  expect(await queued.tool.handler({ title: "Next", task: "Do it.", type: "page" }, toolContext({ threadId: "thr_g" }))).toMatchObject({
    status: "queued",
    message: "Queued the page subagent “Next”: another page subagent is running, and this one starts by itself when it ends. Its result reaches you as a note on your next turn; it wakes you only if it fails. Until then do not edit page/ yourself."
  });
  // Started while answering the user: its end wakes the personal agent to tell them.
  const answering = personalTool("started", true);
  expect(await answering.tool.handler({ title: "Usage first", task: "Do it.", type: "page" }, toolContext({ threadId: "thr_g" }))).toMatchObject({
    message: "Started the page subagent “Usage first”. When it ends, its result reaches you as a note and wakes you, so you can tell the user. Until then do not edit page/ yourself."
  });
  expect(answering.started.at(-1)).toMatchObject({ type: "page", wakeWhenDone: true });
  const answeringQueued = personalTool("queued", true);
  expect(await answeringQueued.tool.handler({ title: "Next", task: "Do it.", type: "page" }, toolContext({ threadId: "thr_g" }))).toMatchObject({
    message: "Queued the page subagent “Next”: another page subagent is running, and this one starts by itself when it ends. When it ends, its result reaches you as a note and wakes you, so you can tell the user. Until then do not edit page/ yourself."
  });
  // Refused as the general one is: from a subagent, or with no task.
  expect(await tool.handler({ title: "Nested", task: "Do it.", type: "page" }, toolContext({ threadId: "thr_child" })))
    .toEqual({ error: "A subagent cannot start another subagent. Do the job yourself." });
  expect(await tool.handler({ title: "Empty", task: " ", type: "page" }, toolContext({ threadId: "thr_g" })))
    .toEqual({ error: "Write the task: the subagent sees nothing else." });
});
