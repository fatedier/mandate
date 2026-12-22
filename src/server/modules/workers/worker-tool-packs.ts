import type { AgentStore } from "../agent/agent-store.js";
import type { PlanStore } from "../plans/plan-store.js";
import { buildWorkersTool } from "./tools/workers-tools.js";
import type { WorkersStore } from "./workers-store.js";
import type { ProjectsStore } from "../projects/projects-store.js";
import type { MemoryManager } from "../memory/manager.js";
import type { LifecyclePublisher } from "../../runtime/events.js";
import type { TmuxRuntime } from "../../runtime/runtimes/tmux-runtime.js";
import { toolPack, type ToolPack } from "../../runtime/tool-packs.js";
import type { TmuxSnapshot } from "../../platform/tmux/tmux-types.js";
import type { TmuxClient } from "../../platform/tmux/tmux.js";
import type { GitClient } from "../../platform/git/git.js";
import type { TaskListItem } from "../../runtime/task-list.js";

export function buildWorkerToolPacks(input: {
  agentStore: AgentStore;
  planStore?: PlanStore;
  projectsStore: ProjectsStore;
  workersStore: WorkersStore;
  getSnapshot: () => TmuxSnapshot | null;
  /** A conversation's queued and running tasks: `workers` (`status`) names its worker's. */
  tasksOfThread?: (threadId: string) => TaskListItem[];
  tmuxClient: TmuxClient;
  gitClient: GitClient;
  tmuxRuntime: TmuxRuntime;
  publishLifecycle: LifecyclePublisher;
  beforeWorkerArchive?: (workerId: string) => void;
  memory?: MemoryManager | null;
}): ToolPack[] {
  return [
    toolPack("workers.lifecycle", ["manager"], [
      buildWorkersTool({
        workersStore: input.workersStore,
        projectsStore: input.projectsStore,
        agentStore: input.agentStore,
        ...(input.planStore ? { planStore: input.planStore } : {}),
        getSnapshot: input.getSnapshot,
        ...(input.tasksOfThread ? { tasksOfThread: input.tasksOfThread } : {}),
        tmuxClient: input.tmuxClient,
        gitClient: input.gitClient,
        tmuxRuntime: input.tmuxRuntime,
        broadcast: input.publishLifecycle,
        beforeWorkerArchive: input.beforeWorkerArchive,
        projectMemoryHint: (projectId) => {
          const project = input.projectsStore.getById(projectId);
          return project && input.memory?.getBrief("project", projectId)
            ? `${project.name} has memory: read its brief with memory({ action: "read", target: "project", project: "${project.name}" }) before directing the worker.`
            : null;
        }
      })
    ])
  ];
}
