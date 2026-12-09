import type { TaskBoardService } from "../task-board/task-board-service.js";
import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../agent/tool-registry.js";
import { VOICE_TOOL_WAKE_ID, type HandoffService } from "./handoff-service.js";
import type { AgentStore } from "../agent/agent-store.js";
import type { WorkersStore } from "../workers/workers-store.js";
import type { WorkItemStore } from "../agent/work-item-store.js";
import type { ProjectsStore } from "../projects/projects-store.js";
import { ManagerThreadService, threadDisplayTitle } from "../agent/manager-threads.js";
import { readThreadRows } from "../agent/tools/read-thread.js";
import type { ThreadArchive } from "../agent/thread-archive.js";
import { ThreadLabelRefusal, type ThreadLabels } from "../agent/thread-labels.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { DutySummaryDto } from "../../../shared/api/schedules.js";
import { attentionInputs, listWaitingOnUser, type WaitingOnUserDeps } from "./waiting-on-user.js";
import { threadContextWord, threadStates } from "./thread-status.js";
import { errorText } from "../../../shared/error-text.js";
import { THREAD_NOTICE_LABEL } from "../../../shared/thread-notice.js";
import { awaitStopParams, messageWorkerParams, noParams, threadsParams } from "./personal-tools-schema.js";

interface PersonalReadToolDeps extends WaitingOnUserDeps {
  agentStore: AgentStore;
  workersStore: WorkersStore;
  workStore: WorkItemStore;
  projectsStore: ProjectsStore;
}

/** What the personal agent reads that no manager tool gives it: the list Home shows. */
export function buildPersonalReadTools(deps: PersonalReadToolDeps): ToolDefinition[] {
  const threads = new ManagerThreadService({ agentStore: deps.agentStore });

  const waiting: ToolDefinition<Record<string, never>, unknown> = {
    name: "waiting_on_you",
    description: "List what waits on the user, most urgent first: threads whose own turn failed or stopped, questions asked of them (by a thread's manager, or a worker's question nobody took up), and, when the manager stop check is on, threads whose latest reply waits for their decision or has a result for them to read.",
    parameters: noParams,
    // By the rule Home shows it by, so the agent and the page agree.
    handler: async () => ({ items: listWaitingOnUser(deps, threads.list()) })
  };

  return [waiting] as ToolDefinition[];
}

/** A value the model gave, or undefined for a blank or null one. */
function given(value: string | null | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

const attempt = <T>(fn: () => T): T | { error: string } => {
  try { return fn(); } catch (err) { return { error: errorText(err) }; }
};

export function buildPersonalActionTools(deps: { handoffs: HandoffService }): ToolDefinition[] {
  const spoken = (ctx: ToolContext) => ctx.wakeId === VOICE_TOOL_WAKE_ID;

  const messageWorker: ToolDefinition<z.infer<typeof messageWorkerParams>, unknown> = {
    name: "message_worker",
    description: "Send a message to a worker the user named. It arrives in the worker's Chat at once, marked as sent by you. You are woken once when that worker next stops.",
    parameters: messageWorkerParams,
    handler: async ({ workerId, text }, ctx) => attempt(() => ({
      handoff: deps.handoffs.sendToWorker({ personalThreadId: ctx.threadId, workerId, text, spoken: spoken(ctx) })
    }))
  };

  const awaitStop: ToolDefinition<z.infer<typeof awaitStopParams>, unknown> = {
    name: "await_stop",
    description: "Be woken once when a thread, or a worker, next stops, without sending anything into it. Give exactly one of threadId and workerId. If it has already stopped, nothing is armed and you are told how it stopped.",
    parameters: awaitStopParams,
    handler: async (args, ctx) => attempt(() => {
      const result = deps.handoffs.awaitStop({ personalThreadId: ctx.threadId, threadId: given(args.threadId), workerId: given(args.workerId) });
      return "stopped" in result
        ? { waiting: false, stopped: result.stopped, label: THREAD_NOTICE_LABEL[result.stopped] }
        : { waiting: true, handoff: result.handoff };
    })
  };

  return [messageWorker, awaitStop] as ToolDefinition[];
}

export interface PersonalThreadsToolDeps extends PersonalReadToolDeps {
  sse?: Pick<AgentSseEmitter, "emit">;
  dutySummary?: (threadId: string) => DutySummaryDto | null;
  projects?: (threadId: string) => readonly string[];
  handoffs?: HandoffService;
  taskBoard?: Pick<TaskBoardService, "detail" | "link">;
  threadArchive?: Pick<ThreadArchive, "archive">;
  threadLabels?: Pick<ThreadLabels, "add" | "remove">;
}

/** What the agent hears when it named a question the thread does not have. */
const ANSWERS_DROPPED = "Sent without `answers`: that thread has no open question to answer.";

const THREADS_DESCRIPTION = [
  "List, read, message, rename, label or archive the user's threads. Pick `action`:",
  "- `list`: open threads (id, title, labels, last activity, sidebar state, worker count), or archived threads with `archived: true`.",
  "- `read`: read the last `limit` rows a person sees in `threadId` (default 10, max 50; works on archived threads too).",
  "- `send`: send `text` to an open `threadId`, or open a new thread with `newThreadTitle` (give exactly one). No confirmation: tell the user where it went. You are woken once when that thread next stops. Optional `answers` (question id `q_…` asked by that thread's manager) and `taskId` (links the thread to the task).",
  "- `rename`: rename an open `threadId` (ordinary or on duty) to `title` when the user asks; the new title stays as the user's name for that thread.",
  "- `label`: add `label` to `threadId` (open or archived), or remove it with `remove: true`. Use an existing label when one fits.",
  "- `archive`: archive an open `threadId` with its workers when the user asks. Refuses while a worker has uncommitted files or unmerged work; pass `confirmedByUser: true` only after the user says to archive anyway."
].join("\n");

/** One tool for every personal-agent thread action: list, read, send, rename,
 *  label and archive. */
export function buildPersonalThreadsTool(deps: PersonalThreadsToolDeps): ToolDefinition<z.infer<typeof threadsParams>, unknown> {
  const threads = new ManagerThreadService({
    agentStore: deps.agentStore,
    ...(deps.sse ? { sse: deps.sse } : {}),
    ...(deps.dutySummary ? { dutySummary: deps.dutySummary } : {}),
    ...(deps.projects ? { projects: deps.projects } : {})
  });
  const labelNames = (threadId: string) => deps.agentStore.threadLabels(threadId).map((label) => label.name);
  const spoken = (ctx: ToolContext) => ctx.wakeId === VOICE_TOOL_WAKE_ID;
  /** Workers already reported as refusing archive per thread; confirmedByUser
   *  confirms only those shown to the user. */
  const shownForArchive = new Map<string, string[]>();

  return {
    name: "threads",
    description: THREADS_DESCRIPTION,
    parameters: threadsParams,
    handler: async (args, ctx) => {
      switch (args.action) {
        case "list": {
          if (args.archived === true) {
            return {
              threads: deps.agentStore.listArchivedManagerThreads().map((t) => ({
                id: t.id, title: threadDisplayTitle(deps.agentStore, t.id), labels: labelNames(t.id), archivedAt: t.archivedAt
              }))
            };
          }
          const workers = deps.workersStore.listAllActive();
          const list = threads.list();
          const inputs = attentionInputs(deps, list);
          const states = threadStates(inputs);
          return {
            threads: inputs.threads.map((t, i) => ({
              id: t.id,
              title: t.title,
              labels: labelNames(t.id),
              lastActivityAt: list[i]!.lastActivityAt,
              state: threadContextWord(t, states.get(t.id) ?? "idle"),
              stopReason: t.failure?.kind === "stopped" ? t.failure.reason : null,
              workerCount: workers.filter((w) => w.ownerThreadId === t.id).length
            }))
          };
        }

        case "read": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for read");
          return readThreadRows(deps.agentStore, threadId, args.limit ?? undefined, ctx);
        }

        case "send": {
          const text = given(args.text)?.trim();
          if (!text) throw new Error("text is required for send");
          if (!deps.handoffs) return { error: "sending to threads is not available" };
          return attempt(() => {
            const threadId = given(args.threadId);
            const taskId = given(args.taskId);
            if (taskId && deps.taskBoard) {
              const task = deps.taskBoard.detail(taskId);
              if (!task || task.deletedAt) return { error: `No such task: ${taskId}.` };
            }
            const answers = given(args.answers)?.trim();
            const dropped = answers !== undefined && !deps.handoffs!.asksNow(threadId);
            const handoff = deps.handoffs!.sendToThread({
              personalThreadId: ctx.threadId,
              threadId,
              newThreadTitle: given(args.newThreadTitle),
              text,
              spoken: spoken(ctx),
              answers: dropped ? undefined : answers,
              ...(taskId ? { taskId } : {})
            });
            if (taskId && deps.taskBoard && handoff.threadId) {
              deps.taskBoard.link(taskId, handoff.threadId, { newThread: handoff.newThreadTitle !== null });
            }
            return dropped ? { note: ANSWERS_DROPPED, handoff } : { handoff };
          });
        }

        case "rename": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for rename");
          if (typeof args.title !== "string") throw new Error("title is required for rename");
          const before = threads.dto(threadId);
          const renamed = threads.rename(threadId, args.title);
          if ("error" in renamed) return { error: renamed.error };
          return { ok: true, threadId: renamed.id, title: renamed.title, previous: before?.title ?? null };
        }

        case "label": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for label");
          if (typeof args.label !== "string") throw new Error("label is required for label");
          if (!deps.threadLabels) return { error: "thread labels are not available" };
          try {
            const labels = args.remove === true
              ? deps.threadLabels.remove(threadId, args.label)
              : deps.threadLabels.add(threadId, args.label, "agent");
            return { labels: labels.map((entry) => entry.name) };
          } catch (err) {
            if (err instanceof ThreadLabelRefusal) return { error: err.message };
            throw err;
          }
        }

        case "archive": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for archive");
          if (!deps.threadArchive) return { error: "archiving threads is not available" };
          const result = await deps.threadArchive.archive({
            threadId,
            confirmed: args.confirmedByUser === true ? shownForArchive.get(threadId) ?? [] : []
          });
          if (result.ok || result.status === 404) shownForArchive.delete(threadId);
          else shownForArchive.set(threadId, [...new Set([...(shownForArchive.get(threadId) ?? []), ...result.workers.map((worker) => worker.id)])]);
          if (result.ok) {
            return {
              ok: true,
              threadId,
              archivedWorkers: result.workers.map((worker) => worker.name),
              ...(result.cleanupFailures.length > 0 ? { cleanupFailures: result.cleanupFailures } : {})
            };
          }
          if (result.status === 404) return { error: result.error };
          return {
            error: result.error,
            workers: result.workers,
            ...(result.archived.length > 0 ? { archivedWorkers: result.archived.map((worker) => worker.name) } : {}),
            ...(result.cleanupFailures.length > 0 ? { cleanupFailures: result.cleanupFailures } : {})
          };
        }
      }
    }
  };
}
