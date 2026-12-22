import type { Database } from "bun:sqlite";
import { displayPersonalAgentName } from "../../../shared/personal-agent-name.js";
import type { Hono } from "hono";
import type { AgentsApiDeps } from "./agent-http-service.js";
import { ThreadDeletion } from "./thread-delete.js";
import { MessageDeletion } from "./message-delete.js";
import { mountAgentsRoutes } from "./agents-api.js";
import { mountMessageImageRoutes } from "./message-images.js";
import { ReplyTabStore, mountReplyTabRoutes } from "./reply-tabs.js";
import { modelSupportsInput, type Config } from "../../config.js";
import { registerWorkItemsRoutes } from "./work-items-routes.js";
import type { WorkItemStore } from "./work-item-store.js";
import { PlanStore } from "../plans/plan-store.js";
import type { CanvasStore } from "../canvas/canvas-store.js";
import type { ProjectsStore } from "../projects/projects-store.js";
import type { ScheduleManager } from "../schedules/schedule-manager.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { TaskBoardService } from "../task-board/task-board-service.js";
import type { WorkersStore } from "../workers/workers-store.js";
import type { SkillRegistry } from "../skills/skill-registry.js";
import { threadWorkerRefs } from "./manager-threads.js";
import type { ConversationScope } from "../../../shared/api/agents.js";

export interface AgentModuleRoutesDeps extends Pick<
  AgentsApiDeps,
  | "agentStore"
  | "wakeScheduler"
  | "compaction"
  | "userMessageQueue"
  | "scopes"
  | "managerThreads"
  | "threadArchive"
  | "backgroundTasks"
  | "dutyReportsFor"
  | "threadLabels"
  | "pendingMonitors"
  | "allPendingMonitors"
  | "threadModels"
  | "supportsInputForThread"
> {
  store: { db: Database };
  planStore?: PlanStore;
  canvasStore: CanvasStore;
  workStore: WorkItemStore;
  projects: ProjectsStore;
  workers: WorkersStore;
  sse: AgentSseEmitter;
  config: Config;
  taskBoard?: Pick<TaskBoardService, "detail" | "threadsDeleting">;
  skillRegistry?: Pick<SkillRegistry, "getEntry" | "learnedSource">;
  isThreadWorking?: (threadId: string) => boolean;
  threadProjects?: (threadId: string) => readonly string[];
  archivedThreadProjects?: (threadIds: readonly string[]) => ReadonlyMap<string, readonly string[]>;
  schedules?: Pick<ScheduleManager, "threadDeleting">;
}

/** The model a thread's input is checked against: its route's first model
 *  (a side chat's is the personal agent's). */
export function modelRefForScope(config: Config, scope: ConversationScope | "side_chat"): string {
  return config.agent[scope === "side_chat" ? "personal" : scope].modelRef;
}

export function mountAgentModuleRoutes(app: Hono, deps: AgentModuleRoutesDeps): void {
  const planStore = deps.planStore ?? new PlanStore(deps.store.db);
  mountMessageImageRoutes(app, { agentStore: deps.agentStore });
  mountReplyTabRoutes(app, { store: new ReplyTabStore(deps.store.db), agentStore: deps.agentStore, sse: deps.sse });
  mountAgentsRoutes(app, {
    agentStore: deps.agentStore,
    canvases: deps.canvasStore,
    ...(deps.taskBoard ? { taskBoard: deps.taskBoard } : {}),
    ...(deps.skillRegistry ? { skills: deps.skillRegistry } : {}),
    workers: deps.workers,
    agentName: () => displayPersonalAgentName(deps.config.agent.personalAgentName),
    wakeScheduler: deps.wakeScheduler,
    compaction: deps.compaction,
    userMessageQueue: deps.userMessageQueue,
    sse: deps.sse,
    scopes: deps.scopes,
    // Read at each request: saving the settings replaces the config in place,
    // and ACP threads cap their budget to their active model's window.
    contextBudgetTokens: (threadId) =>
      (threadId && deps.compaction?.contextBudgetTokensForThread?.(threadId)) ||
      deps.config.agent.compressionThresholdTokens,
    managerThreads: deps.managerThreads,
    threadArchive: deps.threadArchive,
    backgroundTasks: deps.backgroundTasks,
    ...(deps.dutyReportsFor ? { dutyReportsFor: deps.dutyReportsFor } : {}),
    threadDeletion: new ThreadDeletion({
      db: deps.store.db, agentStore: deps.agentStore, canvases: deps.canvasStore, isBusy: deps.isThreadWorking, sse: deps.sse,
      ...(deps.threadProjects ? { projects: deps.threadProjects } : {}),
      ...(deps.archivedThreadProjects ? { archivedProjectsByThread: deps.archivedThreadProjects } : {}),
      ...(deps.schedules || deps.taskBoard ? {
        onDelete: (threadId: string, deletedThreadIds: readonly string[]) => {
          const tellSchedules = deps.schedules?.threadDeleting(threadId) ?? null;
          const tellTasks = deps.taskBoard?.threadsDeleting(deletedThreadIds) ?? null;
          if (!tellSchedules && !tellTasks) return null;
          return () => {
            tellSchedules?.();
            tellTasks?.();
          };
        }
      } : {})
    }),
    messageDeletion: new MessageDeletion({
      db: deps.store.db, agentStore: deps.agentStore, sse: deps.sse,
      // A manager thread's own summary (its latest activity, its title while unnamed) is sent again.
      onDeleted: (threadId) => { deps.managerThreads?.publish(threadId); }
    }),
    ...(deps.threadLabels ? { threadLabels: deps.threadLabels } : {}),
    pendingMonitors: deps.pendingMonitors,
    allPendingMonitors: deps.allPendingMonitors,
    ...(deps.threadModels ? { threadModels: deps.threadModels } : {}),
    ...(deps.supportsInputForThread ? { supportsInputForThread: deps.supportsInputForThread } : {}),
    listThreadWorkers: (threadId, archived) =>
      threadWorkerRefs({ workers: deps.workers, projects: deps.projects, agentStore: deps.agentStore }, threadId, archived),
    // A subagent's thread takes no message from a person: no route posts to one.
    modelSupportsInput: (scope, input) => scope !== "subagent" && modelSupportsInput(deps.config, modelRefForScope(deps.config, scope), input)
  });

  registerWorkItemsRoutes(app, { workStore: deps.workStore, sse: deps.sse, planStore });
}
