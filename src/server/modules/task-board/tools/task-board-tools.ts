import type { z } from "zod";
import type { ToolDefinition } from "../../agent/tool-registry.js";
import type { AgentStore } from "../../agent/agent-store.js";
import { localTimeZone } from "../../../platform/time/agent-time.js";
import type { TaskStatus } from "../../../../shared/api/task-board.js";
import { TASK_STATUSES } from "../../../../shared/task-board.js";
import { TaskBoardRefusal, type TaskBoardService } from "../task-board-service.js";
import { renderTaskBlock, renderTaskLine, renderTasksSection, TASK_STATUS_WORD, type TaskTextClock } from "../task-text.js";
import { taskBoardParams } from "./task-board-tools-schema.js";

/** The board's status for each word the agent may set. */
const STATUS_OF_WORD = new Map(TASK_STATUSES.map((status) => [TASK_STATUS_WORD[status], status]));

const DESCRIPTION = [
  "User's task board. Actions:",
  "- `list` / `read`: list open tasks (or `includeClosed: true`), or read full `taskId`.",
  "- `create` / `edit`: create (`title`, optional `description`/`dueDate`/`dueTime`/`status`) or edit `taskId` (only when user asks).",
  "- `set_status`: move `taskId` with `status` + one-line `note` (terminal/parked moves follow prompt ownership rules).",
  "- `write_result`: replace `taskId`'s Markdown `result`.",
  "- `comment` / `delete_comment`: add comment or remove your own plain comment (`set_status` comments cannot be deleted).",
  "- `add_label` / `remove_label`: manage `label` on `taskId` (reuse existing board labels).",
  "- `link_thread` / `unlink_thread`: attach/detach a manager `threadId` on `taskId`."
].join("\n");

const NOTE_REQUIRED = "Say in one line why it moves: the note is your comment on the task.";
const NOTHING_TO_EDIT = "Give what to change: title, description, dueDate, dueTime or clearDue.";
const MANAGER_ONLY_LINK = "Only a manager thread can be linked to a task.";
const MANAGER_ONLY_UNLINK = "Only a manager thread can be unlinked from a task.";
const noSuchTask = (id: string) => `No such task: ${id}.`;

/** A value the model gave, or undefined for a blank or null one. */
const given = (value: string | null | undefined): string | undefined => (value?.trim() ? value.trim() : undefined);

export interface TaskBoardToolDeps {
  taskBoard: TaskBoardService;
  agentStore: Pick<AgentStore, "getThreadById">;
  agentName: () => string;
  timeZone?: () => string;
  now?: () => number;
}

/** The personal agent's one task tool. Managers have none: what a thread
 *  does reaches a task through the personal agent. */
export function buildTaskBoardTools(deps: TaskBoardToolDeps): ToolDefinition[] {
  const clock = (): TaskTextClock => ({ timeZone: deps.timeZone?.() ?? localTimeZone(), now: deps.now?.() ?? Date.now() });
  const board = deps.taskBoard;
  const live = (id: string | undefined) => {
    const task = id ? board.detail(id) : null;
    if (!task || task.deletedAt) throw new TaskBoardRefusal(noSuchTask(id ?? ""), 404);
    return task;
  };
  const line = (id: string) => renderTaskLine(live(id), clock());

  const tool: ToolDefinition<z.infer<typeof taskBoardParams>, unknown> = {
    name: "task_board",
    description: DESCRIPTION,
    parameters: taskBoardParams,
    handler: async (args) => {
      const taskId = given(args.taskId);
      try {
        switch (args.action) {
          case "list":
            return args.includeClosed
              ? board.list().map((t) => renderTaskLine(t, clock())).join("\n") || "No tasks."
              : renderTasksSection(board.list(), clock());
          case "read":
            return renderTaskBlock(live(taskId), "personal", { ...clock(), agentName: deps.agentName() });
          case "create": {
            const rawStatus = given(args.status);
            let initialStatus: "todo" | "progress" = "todo";
            if (rawStatus !== undefined) {
              if (rawStatus === "todo") initialStatus = "todo";
              else if (rawStatus === "in progress") initialStatus = "progress";
              else throw new TaskBoardRefusal("create status must be todo or in progress");
            }
            const task = board.create(
              {
                title: given(args.title) ?? "",
                description: args.description ?? "",
                dueDate: given(args.dueDate) ?? null,
                dueTime: given(args.dueTime) ?? null,
                status: initialStatus
              },
              "agent"
            );
            return renderTaskLine(task, clock());
          }
          case "edit": {
            const task = live(taskId);
            const patch: Parameters<TaskBoardService["edit"]>[1] = {};
            const title = given(args.title);
            const description = given(args.description);
            const dueDate = given(args.dueDate);
            const dueTime = given(args.dueTime);
            if (title !== undefined) patch.title = title;
            if (description !== undefined) patch.description = description;
            if (args.clearDue) patch.dueDate = null;
            else if (dueDate !== undefined) patch.dueDate = dueDate;
            if (!args.clearDue && dueTime !== undefined) patch.dueTime = dueTime;
            if (Object.keys(patch).length === 0) return { error: NOTHING_TO_EDIT };
            board.edit(task.id, patch);
            return line(task.id);
          }
          case "set_status": {
            const status = args.status ? STATUS_OF_WORD.get(args.status) : undefined;
            const task = live(taskId);
            if (!status) throw new TaskBoardRefusal("status is backlog, todo, in progress, in review, done or cancelled");
            if (task.status !== status && !given(args.note)) return { error: NOTE_REQUIRED };
            board.setStatus(task.id, status as TaskStatus, "agent", given(args.note));
            return line(task.id);
          }
          case "write_result":
            board.writeResult(live(taskId).id, args.result ?? "");
            return line(taskId!);
          case "comment": {
            const entry = board.comment(live(taskId).id, args.text ?? "", "agent");
            return `${line(taskId!)}\nYour comment is ${entry.id}.`;
          }
          case "delete_comment":
            board.deleteComment(live(taskId).id, given(args.commentId) ?? "", "agent");
            return line(taskId!);
          case "add_label":
            board.addLabel(live(taskId).id, args.label ?? "", "agent");
            return line(taskId!);
          case "remove_label":
            board.removeLabel(live(taskId).id, args.label ?? "");
            return line(taskId!);
          case "link_thread":
          case "unlink_thread": {
            const task = live(taskId);
            const threadId = given(args.threadId);
            if (!threadId) return { error: "threadId is required." };
            const thread = deps.agentStore.getThreadById(threadId);
            if (!thread || thread.scope !== "manager") {
              return { error: args.action === "link_thread" ? MANAGER_ONLY_LINK : MANAGER_ONLY_UNLINK };
            }
            if (args.action === "link_thread") board.link(task.id, thread.id);
            else board.unlink(task.id, thread.id);
            return line(task.id);
          }
        }
      } catch (err) {
        if (err instanceof TaskBoardRefusal) return { error: err.message };
        throw err;
      }
    }
  };
  return [tool as ToolDefinition];
}
