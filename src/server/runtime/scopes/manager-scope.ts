import type { AgentStore } from "../../modules/agent/agent-store.js";
import { withLearnedSkillGuidance } from "../../modules/skills/learned-skill-guidance.js";
import type { WorkerRecordStore } from "../../modules/plans/record-store.js";
import type { ProjectsStore } from "../../modules/projects/projects-store.js";
import type { WorkersStore } from "../../modules/workers/workers-store.js";
import type { WorkItemStore } from "../../modules/agent/work-item-store.js";
import type { SkillRegistry } from "../../modules/skills/skill-registry.js";
import { managerResourcesDir } from "../../platform/fs/resources.js";
import { ToolRegistry, ToolDispatcher, type ToolDefinition } from "../../modules/agent/tool-registry.js";
import { DEFERRED_MANAGER_TOOLS } from "../../modules/agent/deferred-tools.js";
import {
  activeToolReviewRules,
  buildManagerInitialContext,
  buildManagerRuntimeSections,
  buildManagerSystemPrompt,
  selectManagerWorkers
} from "../../modules/agent/system-prompt.js";
import { buildWorkItemWakeSections } from "../../modules/agent/wake-work-items-context.js";
import { renderRuntimeContextOutput, type RuntimeContextSection } from "../../modules/agent/wake-runtime-context.js";
import type { ScopeRuntime, WrappedDispatcher } from "../scope.js";
import { registerToolPacks, type ToolPack } from "../tool-packs.js";
import type { MemoryManager } from "../../modules/memory/manager.js";
import { buildMemorySection } from "../../modules/memory/context-section.js";
import type { Config } from "../../config.js";
import type { PlanStore } from "../../modules/plans/plan-store.js";
import type { WorkerPlanDto } from "../../../shared/api/plans.js";
import { QUESTIONS_TOOL } from "../../../shared/questions.js";
import { NAME_THREAD_TOOL } from "../../modules/agent/tools/thread-tools.js";
import type { DutyThreads } from "../../modules/schedules/duty-context.js";
import type { ThreadNotes } from "../../modules/agent/thread-notes.js";

const SKILLS_REFRESH_THROTTLE_MS = 5 * 60 * 1000;

export interface ManagerScopeDeps {
  config?: Config;
  agentStore: AgentStore;
  projectsStore: ProjectsStore;
  workersStore: WorkersStore;
  workStore?: WorkItemStore | null;
  skillRegistry: SkillRegistry;
  memory?: MemoryManager | null;
  /** Workers' task records, beside their plans: the memory section reads them. */
  records: WorkerRecordStore;
  toolPacks?: ToolPack[];
  /** Plans stand in the worker index and the briefing lines. */
  planStore?: PlanStore;
  /** A turn running, or a message waiting to start one. */
  isBusy?: (threadId: string) => boolean;
  /** Duty threads (manager threads with schedules): their own context block,
   *  and no question to the owner (what needs the owner goes in their report). */
  duty?: DutyThreads;
  /** Tools swapped in place by name for duty threads (e.g. list-only `secrets`). */
  dutyToolOverrides?: ToolDefinition[];
  /** A long thread's notes: shown once it has been compacted a few times. */
  threadNotes?: ThreadNotes;
}

/** Tools a duty thread is not offered: it does not ask the owner or rename itself. */
const DUTY_WITHHELD: ReadonlySet<string> = new Set([QUESTIONS_TOOL, NAME_THREAD_TOOL]);

/** Build the manager-scope runtime: the cross-project planner with bash/file
 *  tools + lifecycle CRUD + UI nav tools. Work reaches a worker as a message. */
export function buildManagerScope(deps: ManagerScopeDeps): ScopeRuntime {
  const registry = new ToolRegistry();
  registerToolPacks(registry, "manager", deps.toolPacks ?? []);
  registry.deferTools(DEFERRED_MANAGER_TOOLS);

  const dispatcher = new ToolDispatcher(registry);

  // Manager tools get their deps via factory closure; just pass ctx through.
  const wrappedDispatcher: WrappedDispatcher = {
    registry: {
      get tools() { return registry.tools; },
      offeredSpecs: () => registry.offeredSpecs(),
      get definitions() { return registry.definitions; }
    },
    dispatch: async (call, ctx) => dispatcher.dispatch(call, ctx)
  };
  // A duty thread's: the same packs without the withheld tools and with
  // duty-specific overrides swapped in place, built once.
  let dutyDispatcher: WrappedDispatcher | null = null;
  const forDuty = (): WrappedDispatcher => {
    if (dutyDispatcher) return dutyDispatcher;
    const dutyRegistry = new ToolRegistry();
    const overrides = new Map((deps.dutyToolOverrides ?? []).map((tool) => [tool.name, tool]));
    registerToolPacks(dutyRegistry, "manager", (deps.toolPacks ?? []).map((pack) => ({
      ...pack,
      tools: pack.tools
        .filter((tool) => !DUTY_WITHHELD.has(tool.name))
        .map((tool) => overrides.get(tool.name) ?? tool)
    })));
    dutyRegistry.deferTools(DEFERRED_MANAGER_TOOLS);
    const dutyTools = new ToolDispatcher(dutyRegistry);
    dutyDispatcher = {
      registry: {
        get tools() { return dutyRegistry.tools; },
        offeredSpecs: () => dutyRegistry.offeredSpecs(),
        get definitions() { return dutyRegistry.definitions; }
      },
      dispatch: async (call, ctx) => dutyTools.dispatch(call, ctx)
    };
    return dutyDispatcher;
  };

  const memorySection = (threadId: string): string => {
    if (!deps.memory) return "";
    // The projects this thread's workers are in, most recently active first:
    // a worker's activity is its conversation, which leaves its worker row as it was.
    const activityOf = (worker: { id: string; updatedAt: string }) => {
      const thread = deps.agentStore.getThreadByScope("worker", worker.id);
      const last = thread ? deps.agentStore.lastActivityAt(thread.id) : null;
      return last ?? worker.updatedAt;
    };
    const projectIdsByActivity = [...new Set(
      deps.workersStore.listActiveOwnedBy(threadId)
        .map((w) => ({ projectId: w.projectId, at: activityOf(w) }))
        .sort((a, b) => b.at.localeCompare(a.at))
        .map((w) => w.projectId)
    )];
    return buildMemorySection({
      memory: deps.memory,
      records: deps.records,
      projects: deps.projectsStore.listActive(),
      agent: { kind: "manager", projectIdsByActivity }
    });
  };

  return {
    scope: "manager",

    verifyScopeId(scopeId) {
      if (scopeId !== null) return "manager scope is a singleton (scopeId must be null)";
      return null;
    },

    async buildSystemPrompt(threadId) {
      const thread = deps.agentStore.getThreadById(threadId);
      if (!thread) return "";
      return buildManagerSystemPrompt({ duty: deps.duty?.isDutyThread(threadId) ?? false });
    },

    async buildInitialContext(threadId) {
      const thread = deps.agentStore.getThreadById(threadId);
      if (!thread) return null;
      await deps.skillRegistry.maybeRefresh(SKILLS_REFRESH_THROTTLE_MS);
      const projects = deps.projectsStore.listActive();
      return buildManagerInitialContext({
        managerDir: managerResourcesDir(),
        projects: projects.map((p) => ({ id: p.id, name: p.name })),
        agentPreferences: deps.config?.agent.preferences,
        toolReviewRules: deps.config ? activeToolReviewRules(deps.config) : "",
        availableSkillsSection: withLearnedSkillGuidance("manager", deps.skillRegistry.renderManifest("manager", { threadId })),
        memorySection: memorySection(threadId)
      });
    },

    buildMemorySection: memorySection,

    async buildRuntimeContextSections(threadId) {
      const thread = deps.agentStore.getThreadById(threadId);
      if (!thread) return null;
      const projects = deps.projectsStore.listActive();
      // Only this thread's active workers; other threads' worker counts are
      // omitted so unrelated activity does not churn this thread's state hash.
      const workers = deps.workersStore.listAllActive().filter((w) => w.ownerThreadId === threadId);
      const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? "(unknown)";
      const workerRunning = (workerId: string) => {
        const worker = deps.agentStore.getThreadByScope("worker", workerId);
        return worker ? deps.isBusy?.(worker.id) ?? false : false;
      };
      // Each worker's plan read once: its index line and any attention/sweep
      // work-item lines below share the cached read.
      const plans = new Map<string, WorkerPlanDto>();
      const planOf = (workerId: string): WorkerPlanDto | null => {
        if (!deps.planStore) return null;
        const read = plans.get(workerId) ?? deps.planStore.get(workerId);
        plans.set(workerId, read);
        return read;
      };
      const workerFacts = (workerId: string) => {
        const item = deps.workStore?.getByWorker(workerId);
        return {
          failure: item?.failedAt && item.failedKind ? { at: item.failedAt, kind: item.failedKind } : null,
          running: workerRunning(workerId)
        };
      };
      const managerWorkers = workers.map((worker) => ({
        id: worker.id, projectName: projectName(worker.projectId),
        name: worker.name, mode: worker.mode, branch: worker.branch ?? null, baseRef: worker.baseRef ?? null,
        updatedAt: worker.updatedAt,
        plan: planOf(worker.id),
        ...workerFacts(worker.id)
      }));
      const indexedWorkerIds = new Set(selectManagerWorkers(managerWorkers).map((w) => w.id));
      const sections: RuntimeContextSection[] = [
        ...buildManagerRuntimeSections({ workers: managerWorkers })
      ];

      const isDuty = deps.duty?.isDutyThread(threadId) ?? false;
      if (deps.workStore) {
        const plansOnce = deps.planStore
          ? { get: (workerId: string) => planOf(workerId)!, askingWorkerIds: () => deps.planStore!.askingWorkerIds() }
          : undefined;
        sections.push(...buildWorkItemWakeSections(threadId, deps.workStore, deps.agentStore, plansOnce, workerRunning, {
          duty: isDuty,
          indexedWorkerIds
        }));
      }
      // One or the other: a duty thread's block shows the same notes folder.
      const dutySections = deps.duty?.sections
        ? deps.duty.sections(threadId)
        : (() => {
            const raw = deps.duty?.context(threadId);
            return raw ? [{ key: "duty", heading: "", body: raw }] : null;
          })();
      if (dutySections) {
        sections.push(...dutySections);
      } else {
        const notesSections = deps.threadNotes?.sections
          ? deps.threadNotes.sections(threadId)
          : deps.threadNotes?.section
            ? (() => {
                const section = deps.threadNotes.section(threadId);
                return section ? [section] : null;
              })()
            : (() => {
                const raw = deps.threadNotes?.context(threadId);
                return raw ? [{ key: "notes", heading: "", body: raw }] : null;
              })();
        if (notesSections) sections.push(...notesSections);
      }
      return sections;
    },

    async buildRuntimeContext(threadId) {
      return renderRuntimeContextOutput(await this.buildRuntimeContextSections!(threadId));
    },

    buildToolScope() {
      return {
        kind: "manager",
        managerDir: managerResourcesDir(),
        projectWorkingDirs: deps.projectsStore.listActive().map((p) => p.workingDir)
      };
    },

    wrappedDispatcher,
    dispatcherForThread: (threadId) => (deps.duty?.isDutyThread(threadId) ? forDuty() : wrappedDispatcher),
    get toolDefinitions() { return registry.rawDefinitions; }
  };
}
