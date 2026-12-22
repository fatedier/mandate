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
import { attentionInputs, type WaitingOnUserDeps } from "./waiting-on-user.js";
import { threadContextWord, threadStates } from "./thread-status.js";
import { errorText } from "../../../shared/error-text.js";
import { THREAD_NOTICE_LABEL } from "../../../shared/thread-notice.js";
import { threadsParams } from "./personal-tools-schema.js";

/** A value the model gave, or undefined for a blank or null one. */
function given(value: string | null | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

const attempt = <T>(fn: () => T): T | { error: string } => {
  try { return fn(); } catch (err) { return { error: errorText(err) }; }
};

export interface PersonalThreadsToolDeps extends WaitingOnUserDeps {
  agentStore: AgentStore;
  workersStore: WorkersStore;
  workStore: WorkItemStore;
  projectsStore: ProjectsStore;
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
  "Manage the user's threads. Actions:",
  "- `list` / `read`: list open (or `archived: true`) threads, or read recent rows of `threadId` (works on archived).",
  "- `send`: send `text` to `threadId` or open a new thread via `newThreadTitle` (give exactly one); wakes you once when it stops.",
  "- `await_stop`: wake once when open `threadId` next stops (or report now if stopped).",
  "- `rename` / `label` / `set_long_lived`: only when asked (or copy task labels on creation).",
  "- `archive`: archive `threadId` and its workers (only when user asks). Refuses long-lived or dirty/unmerged workers without `confirmedByUser: true`: ask user if dirty/unmerged; if `dirtyFiles === 0` with only squash/rebase/stale-base false positive, retry with `confirmedByUser: true` (+ `forceDeleteBranches: true` to drop merged local branches)."
].join("\n");

/** One tool for every personal-agent thread action: list, read, send,
 *  await_stop, rename, label and archive. */
export function buildPersonalThreadsTool(deps: PersonalThreadsToolDeps): ToolDefinition<z.infer<typeof threadsParams>, unknown> {
  const threads = new ManagerThreadService({
    agentStore: deps.agentStore,
    ...(deps.sse ? { sse: deps.sse } : {}),
    ...(deps.dutySummary ? { dutySummary: deps.dutySummary } : {}),
    ...(deps.projects ? { projects: deps.projects } : {})
  });
  const labelNames = (threadId: string) => deps.agentStore.threadLabels(threadId).map((label) => label.name);
  const spoken = (ctx: ToolContext) => ctx.wakeId === VOICE_TOOL_WAKE_ID;
  /** Workers already reported as refusing archive per thread, along with the
   *  branch tip observed at refusal so `forceDeleteBranches` only deletes a
   *  branch still at that verified tip. */
  const shownForArchive = new Map<string, Map<string, { branch: string; tip: string } | null>>();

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
            threads: inputs.threads.map((t, i) => {
              const openQuestions = list[i]!.questions.map((q) => ({
                id: q.id,
                question: q.question,
                ...(q.options.length > 0 ? { options: q.options.map((o) => o.label) } : {})
              }));
              const openSecretRequests = [...(deps.secretAsks?.(t.id) ?? [])];
              const errorReason = t.failure?.kind === "error" && t.failure.reason ? t.failure.reason : undefined;
              const heldBackReason = t.heldBack?.reason ? t.heldBack.reason : undefined;
              return {
                id: t.id,
                title: t.title,
                ...(list[i]!.longLived ? { longLived: true } : {}),
                labels: labelNames(t.id),
                lastActivityAt: list[i]!.lastActivityAt,
                state: threadContextWord(t, states.get(t.id) ?? "idle"),
                stopReason: t.failure?.kind === "stopped" ? t.failure.reason : null,
                workerCount: workers.filter((w) => w.ownerThreadId === t.id).length,
                ...(openQuestions.length > 0 ? { openQuestions } : {}),
                ...(openSecretRequests.length > 0 ? { openSecretRequests } : {}),
                ...(errorReason ? { errorReason } : {}),
                ...(heldBackReason ? { heldBackReason } : {})
              };
            })
          };
        }

        case "read": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for read");
          const out = readThreadRows(deps.agentStore, threadId, args.limit ?? undefined, ctx);
          if ("error" in out || out.archivedAt) return out;
          const openQuestions = deps.agentStore.openQuestions(threadId).map((q) => ({
            id: q.id,
            question: q.question,
            ...(q.options.length > 0 ? { options: q.options.map((o) => o.label) } : {})
          }));
          const openSecretRequests = [...(deps.secretAsks?.(threadId) ?? [])];
          const dto = threads.dto(threadId);
          const errorReason = dto?.failed && dto.stopReason === null
            ? (deps.agentStore.getLatestWakeForThread(threadId)?.errorMessage || undefined)
            : undefined;
          const stopReason = dto?.failed && dto.stopReason !== null ? dto.stopReason : undefined;
          const heldBackReason = deps.heldBack?.(threadId)?.reason || undefined;
          return {
            ...out,
            ...(dto?.longLived ? { longLived: true } : {}),
            ...(openQuestions.length > 0 ? { openQuestions } : {}),
            ...(openSecretRequests.length > 0 ? { openSecretRequests } : {}),
            ...(errorReason ? { errorReason } : {}),
            ...(stopReason ? { stopReason } : {}),
            ...(heldBackReason ? { heldBackReason } : {})
          };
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
            const newThreadTitle = given(args.newThreadTitle);
            const handoff = deps.handoffs!.sendToThread({
              personalThreadId: ctx.threadId,
              threadId,
              newThreadTitle,
              ...(newThreadTitle && args.longLived === true ? { longLived: true } : {}),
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

        case "await_stop": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for await_stop");
          if (!deps.handoffs) return { error: "waiting on threads is not available" };
          return attempt(() => {
            const result = deps.handoffs!.awaitStop({ personalThreadId: ctx.threadId, threadId });
            return "stopped" in result
              ? { waiting: false, stopped: result.stopped, label: THREAD_NOTICE_LABEL[result.stopped] }
              : { waiting: true, handoff: result.handoff };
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

        case "set_long_lived": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for set_long_lived");
          if (typeof args.longLived !== "boolean") throw new Error("longLived is required for set_long_lived");
          const updated = threads.setLongLived(threadId, args.longLived);
          if ("error" in updated) return { error: updated.error };
          return { ok: true, threadId: updated.id, longLived: updated.longLived };
        }

        case "archive": {
          const threadId = given(args.threadId);
          if (!threadId) throw new Error("threadId is required for archive");
          if (!deps.threadArchive) return { error: "archiving threads is not available" };
          const current = typeof deps.agentStore.getThreadById === "function"
            ? deps.agentStore.getThreadById(threadId)
            : null;
          if (current && current.scope === "manager" && !current.archivedAt && current.longLived && args.confirmedByUser !== true) {
            return {
              error: "This thread is marked long-lived. Skip it during routine cleanup; only retry with confirmedByUser: true if the user specifically asked to archive this thread.",
              longLived: true
            };
          }
          const shown = shownForArchive.get(threadId);
          const confirmedIds = args.confirmedByUser === true && shown ? [...shown.keys()] : [];
          let forceDeleteBranches: Record<string, { branch: string; tip: string }> | undefined;
          if (args.confirmedByUser === true && args.forceDeleteBranches === true && shown) {
            const verified: Record<string, { branch: string; tip: string }> = {};
            for (const [workerId, at] of shown) {
              if (at) verified[workerId] = at;
            }
            if (Object.keys(verified).length > 0) forceDeleteBranches = verified;
          }
          const result = await deps.threadArchive.archive({
            threadId,
            confirmed: confirmedIds,
            ...(forceDeleteBranches ? { forceDeleteBranches } : {})
          });
          if (result.ok || result.status === 404) shownForArchive.delete(threadId);
          else {
            const next = new Map(shownForArchive.get(threadId));
            for (const worker of result.workers) {
              next.set(
                worker.id,
                worker.branch && worker.branchTip ? { branch: worker.branch, tip: worker.branchTip } : null
              );
            }
            shownForArchive.set(threadId, next);
          }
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
