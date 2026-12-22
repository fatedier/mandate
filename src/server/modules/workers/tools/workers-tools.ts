import type { z } from "zod";
import type { ToolContext, ToolDefinition } from "../../agent/tool-registry.js";
import type { AgentStore } from "../../agent/agent-store.js";
import { threadDisplayTitle } from "../../agent/manager-threads.js";
import { limitToolText } from "../../agent/tool-result-format.js";
import { isModelOnlySource } from "../../../../shared/agent-message-types.js";
import type { ArchiveCheckDto } from "../../../../shared/api/workers.js";
import type { ProjectsStore } from "../../projects/projects-store.js";
import type { WorkersStore } from "../workers-store.js";
import {
  archiveWorkerCascade,
  createWorkerWithMaterialization,
  restoreWorkerMaterialization,
  workerRowToDto,
  type ArchiveWorkerCleanupFailure
} from "../worker-service.js";
import { ownerRefusal } from "../ownership.js";
import type { LifecyclePublisher } from "../../../runtime/events.js";
import type { TmuxRuntime } from "../../../runtime/runtimes/tmux-runtime.js";
import type { TmuxSnapshot } from "../../../platform/tmux/tmux-types.js";
import type { TmuxClient } from "../../../platform/tmux/tmux.js";
import type { GitClient } from "../../../platform/git/git.js";
import type { TaskListItem } from "../../../runtime/task-list.js";
import { renderPlanText } from "../../../../shared/plan-text.js";
import type { PlanStore } from "../../plans/plan-store.js";
import { readerCut, serializeMessageForAgent } from "./worker-thread-format.js";
import { readOnlyWorkersParams, workersParams } from "./workers-tools-schema.js";

const FULL_DESCRIPTION = [
  "Inspect and manage workers across projects. Actions:",
  "- list: active workers across all threads (optional `projectId`); direct only `yours: true`.",
  "- status / read / plan: inspect a worker's analyzer/panes/tasks (`status`), last `limit` messages (`read`, default 10, max 50), or plan (`plan`, optional `includeHistory`).",
  "- create: start a worker (`projectId`, `name`, `mode`). `branch` is required for all 3 git modes (`new-branch-new-worktree`, `existing-branch-new-worktree`, `existing-branch-existing-worktree`); `worktreePath` is only for `existing-branch-existing-worktree` (ignored for new worktrees); optional `baseRef` for `new-branch-new-worktree`.",
  "- archive: archive a finished worker (`workerId`) after the user confirms its work is done; releases tmux window and (for app-created worktrees/branches, defaulting to `true`) worktree/branch while keeping record, chat, plan, and reports (`restore` recreates workspace). Refuses dirty worktrees or unmerged branches: ask the user before `confirmedByUser: true` if dirty/genuinely unmerged; if clean and verified as a squash/rebase/stale-base false positive for already-merged work, pass `confirmedByUser: true` (+ `forceDeleteBranch: true` to drop the local branch).",
  "- restore: recreate an archived worker's tmux window and workspace (`workerId`, optional mode/git overrides)."
].join("\n");

export const READONLY_WORKERS_DESCRIPTION = [
  "Inspect active workers across projects (read-only). Actions:",
  "- list: active workers across all threads (optional `projectId`) with owning thread.",
  "- status / read / plan: inspect a worker's analyzer/panes/tasks (`status`), last `limit` messages (`read`, default 10, max 50), or plan (`plan`, optional `includeHistory`)."
].join("\n");

/** A value the model gave, or undefined for a blank or null one. */
const given = (value: string | null | undefined): string | undefined => (value?.trim() ? value.trim() : undefined);

export interface WorkerSummary {
  id: string;
  projectId: string;
  projectName: string;
  /** URL-safe project identifier: the project's part of a page address. */
  projectSlug: string;
  name: string;
  mode: string;
  branch: string | null;
  baseRef: string | null;
  workingDir: string | null;
  /** URL-safe worker identifier: the worker's part of a page address. */
  slug: string;
  ownership: "app" | "adopted";
  /** The thread that owns this worker; you direct only your own. */
  ownerThreadId: string | null;
  ownerThreadTitle: string | null;
  yours: boolean;
}

export interface WorkerPaneInfo {
  paneId: string;
  status: string;
  command: string;
  commandTruncated?: boolean;
  summary: string;
  summaryTruncated?: boolean;
  changedAt: string | null;
}

export type WorkersToolResult =
  | string
  | { workers: WorkerSummary[] }
  | {
    worker?: {
      id: string;
      name: string;
      slug: string;
      projectId: string;
      projectName: string;
      projectSlug: string;
      mode: string;
      branch: string | null;
      baseRef: string | null;
      workingDir: string | null;
    };
    aggregateStatus?: string;
    aggregateTitle?: string;
    panes?: WorkerPaneInfo[];
    backgroundTasks?: TaskListItem[];
    error?: string;
  }
  | { messages?: Array<ReturnType<typeof serializeMessageForAgent>>; error?: string }
  | {
    ok?: true;
    workerId?: string;
    workerName?: string;
    workerSlug?: string;
    memory?: string;
    cleanupFailures?: ArchiveWorkerCleanupFailure[];
    check?: ArchiveCheckDto;
    error?: string;
  };

export interface WorkersToolDeps {
  workersStore: WorkersStore;
  projectsStore: ProjectsStore;
  agentStore?: AgentStore;
  planStore?: PlanStore;
  getSnapshot?: () => TmuxSnapshot | null;
  /** A conversation's queued and running tasks: `status` names its worker's. */
  tasksOfThread?: (threadId: string) => TaskListItem[];
  tmuxClient?: TmuxClient;
  gitClient?: GitClient;
  tmuxRuntime?: TmuxRuntime;
  broadcast?: LifecyclePublisher;
  refreshTmux?: () => void;
  beforeWorkerArchive?: (workerId: string) => void;
  /** A line pointing at the project's brief, or null when it has none. */
  projectMemoryHint?: (projectId: string) => string | null;
  /** Expose only `list`, `status`, `read`, and `plan` in schema and runtime handler. */
  readOnly?: boolean;
}

const READONLY_ACTIONS: ReadonlySet<unknown> = new Set(["list", "status", "read", "plan"]);

export function buildWorkersTool(deps: WorkersToolDeps): ToolDefinition<z.infer<typeof workersParams>, WorkersToolResult> {
  const full: ToolDefinition<z.infer<typeof workersParams>, WorkersToolResult> = {
    name: "workers",
    description: FULL_DESCRIPTION,
    parameters: workersParams,
    handler: async (args, ctx) => {
      switch (args.action) {
        case "list":
          return handleList(args, ctx, deps);
        case "status":
          return handleStatus(args, deps);
        case "read":
          return handleRead(args, ctx, deps);
        case "plan":
          return handlePlan(args, deps);
        case "create":
          return handleCreate(args, ctx, deps);
        case "archive":
          return handleArchive(args, ctx, deps);
        case "restore":
          return handleRestore(args, ctx, deps);
      }
    }
  };
  return deps.readOnly ? (wrapReadOnlyWorkersTool(full) as ToolDefinition<z.infer<typeof workersParams>, WorkersToolResult>) : full;
}

/** Wraps a `workers` tool with a narrowed read-only schema and runtime guard so
 *  the personal agent and read-only scopes can only run `list`, `status`, `read`, and `plan`. */
export function wrapReadOnlyWorkersTool(tool: ToolDefinition): ToolDefinition {
  return {
    name: "workers",
    description: READONLY_WORKERS_DESCRIPTION,
    parameters: readOnlyWorkersParams,
    handler: async (args, ctx) => {
      const action = args && typeof args === "object" ? (args as { action?: unknown }).action : undefined;
      if (!READONLY_ACTIONS.has(action)) {
        throw new Error(`action "${typeof action === "string" ? action : "(none)"}" is not permitted for read-only worker access`);
      }
      return tool.handler(args as never, ctx);
    }
  };
}

function handleList(
  args: z.infer<typeof workersParams>,
  ctx: ToolContext,
  deps: WorkersToolDeps
): { workers: WorkerSummary[] } {
  const caller = ctx.threadId;
  const projectId = given(args.projectId);
  const workers = projectId
    ? deps.workersStore.listActiveByProject(projectId)
    : deps.workersStore.listAllActive();
  const projectInfo = (id: string): { name: string; slug: string } => {
    const p = deps.projectsStore.getById(id);
    return {
      name: p?.name ?? "(unknown)",
      slug: p?.tmuxSessionName ?? ""
    };
  };
  return {
    workers: workers.map((worker) => {
      const proj = projectInfo(worker.projectId);
      return {
        id: worker.id,
        projectId: worker.projectId,
        projectName: proj.name,
        projectSlug: proj.slug,
        name: worker.name,
        mode: worker.mode,
        branch: worker.branch ?? null,
        baseRef: worker.baseRef ?? null,
        workingDir: worker.worktreePath ?? null,
        slug: worker.tmuxWindowName,
        ownership: worker.ownership,
        ownerThreadId: worker.ownerThreadId,
        ownerThreadTitle: worker.ownerThreadId && deps.agentStore ? threadDisplayTitle(deps.agentStore, worker.ownerThreadId) : null,
        yours: worker.ownerThreadId === caller
      };
    })
  };
}

function handlePlan(args: z.infer<typeof workersParams>, deps: WorkersToolDeps): WorkersToolResult {
  const workerId = given(args.workerId);
  if (!workerId) return { error: "workerId is required" };
  if (!deps.planStore) return { error: "worker plans are not configured in this scope" };
  const worker = deps.workersStore.getById(workerId);
  if (!worker) return { error: `worker not found: ${workerId}` };
  if (worker.archivedAt) return { error: `worker is archived: ${workerId}` };
  const includeHistory = args.includeHistory === true;
  const plan = includeHistory ? deps.planStore.get(workerId) : deps.planStore.pagePlan(workerId);
  return renderPlanText(plan, { includeHistory, readTool: 'workers (action: "plan")' });
}

function handleStatus(args: z.infer<typeof workersParams>, deps: WorkersToolDeps): WorkersToolResult {
  const workerId = given(args.workerId);
  if (!workerId) return { error: "workerId is required" };
  const worker = deps.workersStore.getById(workerId);
  if (!worker) return { error: `worker not found: ${workerId}` };
  if (worker.archivedAt) return { error: `worker is archived: ${workerId}` };
  const project = deps.projectsStore.getById(worker.projectId);
  if (!project) return { error: `project not found for worker: ${workerId}` };

  const snapshot = deps.getSnapshot?.() ?? null;
  const session = snapshot?.sessions.find((s) => s.sessionName === project.tmuxSessionName);
  const window = session?.windows.find((w) => w.windowName === worker.tmuxWindowName);

  const panes: WorkerPaneInfo[] = (window?.panes ?? []).map((p) => {
    const command = limitToolText(p.currentCommand ?? "", 240);
    const summary = limitToolText(p.analysis?.summary ?? "", 600);
    return {
      paneId: p.paneId,
      status: p.analysis?.status ?? "unknown",
      command: command.text,
      ...(command.truncated ? { commandTruncated: true } : {}),
      summary: summary.text,
      ...(summary.truncated ? { summaryTruncated: true } : {}),
      changedAt: p.changedAt ?? null
    };
  });

  const thread = deps.agentStore?.getThreadByScope("worker", workerId);
  const backgroundTasks = thread && deps.tasksOfThread ? deps.tasksOfThread(thread.id) : [];

  return {
    worker: {
      id: worker.id,
      name: worker.name,
      slug: worker.tmuxWindowName,
      projectId: project.id,
      projectName: project.name,
      projectSlug: project.tmuxSessionName,
      mode: worker.mode,
      branch: worker.branch,
      baseRef: worker.baseRef,
      workingDir: worker.worktreePath ?? project.workingDir
    },
    aggregateStatus: window?.aggregate?.status ?? "unknown",
    aggregateTitle: window?.aggregate?.title ?? "",
    panes,
    backgroundTasks
  };
}

function handleRead(
  args: z.infer<typeof workersParams>,
  ctx: ToolContext,
  deps: WorkersToolDeps
): WorkersToolResult {
  const workerId = given(args.workerId);
  if (!workerId) return { error: "workerId is required" };
  if (!deps.agentStore) return { error: "agentStore is required to read worker thread" };
  const worker = deps.workersStore.getById(workerId);
  if (!worker) return { error: `worker not found: ${workerId}` };
  if (worker.archivedAt) return { error: `worker is archived: ${workerId}` };
  const thread = deps.agentStore.getThreadByScope("worker", workerId);
  if (!thread) return { messages: [] };
  // What only the worker's model reads is not its conversation.
  const all = deps.agentStore.getActiveMessages(thread.id).filter((m) => !isModelOnlySource(m.source));
  const n = args.limit ?? 10;
  const cut = readerCut(ctx);
  return { messages: all.slice(-n).map((message) => serializeMessageForAgent(message, cut)) };
}

async function handleCreate(
  args: z.infer<typeof workersParams>,
  ctx: ToolContext,
  deps: WorkersToolDeps
): Promise<WorkersToolResult> {
  const projectId = given(args.projectId);
  const name = given(args.name);
  const mode = args.mode ?? undefined;
  if (!projectId) return { error: "projectId is required" };
  if (!name) return { error: "name is required" };
  if (!mode) return { error: "mode is required" };
  if (!deps.agentStore || !deps.tmuxClient || !deps.tmuxRuntime || !deps.broadcast) {
    return { error: "worker creation is not configured in this scope" };
  }
  // The thread that starts a worker owns it.
  const r = await createWorkerWithMaterialization(
    {
      projectId,
      name,
      mode,
      branch: given(args.branch),
      baseRef: given(args.baseRef),
      worktreePath: given(args.worktreePath),
      ownerThreadId: ctx.threadId
    },
    {
      workers: deps.workersStore,
      projects: deps.projectsStore,
      agentStore: deps.agentStore,
      tmuxClient: deps.tmuxClient,
      gitClient: deps.gitClient,
      tmuxRuntime: deps.tmuxRuntime
    }
  );
  if (!r.ok) return { error: r.error };
  deps.broadcast({ type: "workerCreated", data: r.worker });
  const hint = deps.projectMemoryHint?.(r.worker.projectId) ?? null;
  return {
    ok: true,
    workerId: r.worker.id,
    workerName: r.worker.name,
    workerSlug: r.worker.tmuxWindowName,
    ...(hint ? { memory: hint } : {})
  };
}

async function handleArchive(
  args: z.infer<typeof workersParams>,
  ctx: ToolContext,
  deps: WorkersToolDeps
): Promise<WorkersToolResult> {
  const workerId = given(args.workerId);
  if (!workerId) return { error: "workerId is required" };
  if (!deps.agentStore || !deps.tmuxClient || !deps.tmuxRuntime || !deps.broadcast) {
    return { error: "worker archiving is not configured in this scope" };
  }
  const refusal = ownerRefusal({ workersStore: deps.workersStore, agentStore: deps.agentStore }, workerId, ctx.threadId);
  if (refusal) return { error: refusal };
  const r = await archiveWorkerCascade(
    {
      id: workerId,
      by: ctx.threadId,
      cleanup: {
        removeWorktree: args.removeWorktree ?? undefined,
        forceRemoveWorktree: args.forceRemoveWorktree ?? undefined,
        deleteBranch: args.deleteBranch ?? undefined,
        forceDeleteBranch: args.forceDeleteBranch ?? undefined
      },
      confirmed: args.confirmedByUser ?? undefined
    },
    {
      projects: deps.projectsStore,
      workers: deps.workersStore,
      tmuxClient: deps.tmuxClient,
      gitClient: deps.gitClient,
      agentStore: deps.agentStore,
      tmuxRuntime: deps.tmuxRuntime,
      broadcast: deps.broadcast,
      refreshTmux: deps.refreshTmux,
      beforeWorkerArchive: deps.beforeWorkerArchive
    }
  );
  if (!r.ok) return { error: r.error, cleanupFailures: r.cleanupFailures, ...(r.check ? { check: r.check } : {}) };
  deps.broadcast({ type: "workerArchived", data: { id: workerId, projectId: r.worker.projectId } });
  return { ok: true, workerId, cleanupFailures: r.cleanupFailures?.length ? r.cleanupFailures : undefined };
}

async function handleRestore(
  args: z.infer<typeof workersParams>,
  ctx: ToolContext,
  deps: WorkersToolDeps
): Promise<WorkersToolResult> {
  const workerId = given(args.workerId);
  if (!workerId) return { error: "workerId is required" };
  if (!deps.agentStore || !deps.tmuxClient || !deps.tmuxRuntime || !deps.broadcast) {
    return { error: "worker restore is not configured in this scope" };
  }
  // The thread that brings a worker back owns it from then on
  // — set in the restore's own write, so the change it
  // announces arms this thread's sweep and not the old owner's.
  const owner = ctx.threadId;
  const r = await restoreWorkerMaterialization(
    {
      id: workerId,
      mode: args.mode ?? undefined,
      branch: given(args.branch),
      baseRef: given(args.baseRef),
      worktreePath: given(args.worktreePath),
      tmuxWindowName: given(args.tmuxWindowName),
      ownerThreadId: owner
    },
    {
      projects: deps.projectsStore,
      workers: deps.workersStore,
      tmuxClient: deps.tmuxClient,
      gitClient: deps.gitClient,
      agentStore: deps.agentStore,
      tmuxRuntime: deps.tmuxRuntime,
      broadcast: deps.broadcast,
      refreshTmux: deps.refreshTmux
    }
  );
  if (!r.ok) return { error: r.error };
  const restored = deps.workersStore.getById(workerId) ?? r.worker;
  deps.broadcast({ type: "workerRestored", data: workerRowToDto(restored) });
  deps.broadcast({ type: "workerOwnerChanged", data: { id: workerId, ownerThreadId: owner } });
  return { ok: true, workerId };
}
