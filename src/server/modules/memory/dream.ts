import type { ModelPauses } from "../llm/model-pauses.js";
import { isNonFallbackLlmError } from "../llm/retry-policy.js";
import { llmAttemptMetadata, runLlmCandidates, type FallbackOrigin } from "../llm/run-candidates.js";
import { ACP_STREAM_IDLE_TIMEOUT_MS } from "../llm/timeouts.js";
import * as os from "node:os";
import type { Database } from "bun:sqlite";
import type {
  ModelMessage,
  TimeoutConfiguration,
  ToolSet
} from "ai";
import type { z } from "zod";
import {
  candidatePausedUntil,
  filterDispatcherImagesForAcp,
  hasUnpausedCandidateAfter,
  isAcpBackgroundCandidate,
  splitCandidateSegments,
  type AcpBackgroundCandidate,
  type CandidateSegment
} from "../acp/acp-task-runner.js";
import { ToolDispatcher, ToolRegistry, type ToolDefinition } from "../agent/tool-registry.js";
import { isToolImageResultContent } from "../agent/wake-message-adapter.js";
import { toolImageTurn, type ImageCapableCandidate } from "../agent/loop-images.js";
import {
  cachedSystemMessage,
  fallbackScopeForRecordedCall,
  recordedStepTurn,
  renderRecordedMessages,
  runRecordedLlmStep,
  type RecordedLlmCandidate,
  type RecordedStepResult,
  type RecordedTurn
} from "../agent/recorded-llm-step.js";
import { createBashTool } from "../agent/tools/bash.js";
import { buildReadFileTool } from "../agent/tools/read-file.js";
import type { AgentScope } from "../agent/tool-scope.js";
import type { WorkersStore } from "../workers/workers-store.js";
import type { ShellCommandRunner } from "../../platform/process/shell-command-runner.js";
import type { AgentMessage, AgentStore } from "../agent/agent-store.js";
import type { ProjectsStore } from "../projects/projects-store.js";
import { newId } from "../../platform/ids.js";
import { nowIso } from "../../platform/time/time.js";
import { errorText } from "../../../shared/error-text.js";
import type { MemoryManager } from "./manager.js";
import type { MemoryEntry, MemoryWriteTx } from "./types.js";
import { entriesDigest } from "./briefs.js";
import { describeAge } from "./age.js";
import { projectsFolders, whereWorkIs } from "./dream-places.js";
import { buildDreamSystemPrompt, buildOpeningMessage, OPENING_RECENT_WORK, OPENING_SEARCHED_MOST, type DreamLearnedSkillLine } from "./dream-prompt.js";
import type { WorkerRecordStore } from "../plans/record-store.js";
import type { LearnedSkillStore } from "../skills/learned-skill-store.js";
import { learnedSkillReachScope } from "../skills/learned-skill-lines.js";
import type { GitClient } from "../../platform/git/git.js";
import {
  arePossibleDuplicatesPrepared,
  briefBytes,
  briefRejection,
  userStatedAt,
  dreamActionRejection,
  partitionContains,
  partitionFilter,
  type MemoryDreamPartition
} from "./dream-rules.js";
import { prepareContentForComparison, type PreparedContent } from "./content-similarity.js";
import { withoutKeptVersion } from "../../../shared/memory-last-update.js";
import { LIST_SCHEMA, SEARCH_SCHEMA, READ_SCHEMA, READ_SKILL_SCHEMA, ACTION_SCHEMA, BRIEF_SCHEMA } from "./dream-schema.js";
import {
  actionText,
  closeInterruptedDreamRuns,
  DreamRunStore,
  formatSourceMessage,
  languageModelId,
  MemoryDreamStepError,
  mergeTarget,
  skillInPartitionReach,
  statedOf,
  stringArray,
  toolLog,
  toolOutput,
  toolResultMessage,
  type DreamStepLog
} from "./dream-run-store.js";

export { closeInterruptedDreamRuns, MemoryDreamStepError };

const DEFAULT_MAX_STEPS = 100;
/** Multi-step ACP dream sessions execute their whole loop inside one prompt;
 *  allow a generous wall-clock ceiling while relying on idle timeouts for stalls. */
const DEFAULT_ACP_DREAM_TOTAL_TIMEOUT_MS = 30 * 60_000;
const SIMILAR_LIMIT = 5;

export type DreamCandidate = RecordedLlmCandidate | AcpBackgroundCandidate;
/** What writing the brief needs once a run's room is used up, at most. */
const BRIEF_RESERVE_TOKENS = 30_000;
/** What a tool asked for once the room is used up gets instead of running. */
const ROOM_USED_UP = "This run's room is used up: write the brief now.";

/** How large a run's conversation may grow while it still acts: the
 *  compaction threshold, less what writing the brief then needs (the smaller
 *  of BRIEF_RESERVE_TOKENS and a fifth of the threshold). */
export function dreamRoomTokens(contextLimitTokens: number): number {
  return contextLimitTokens - Math.min(BRIEF_RESERVE_TOKENS, Math.floor(contextLimitTokens / 5));
}

export interface MemoryDreamerOptions {
  db: Database;
  memory: MemoryManager;
  /** Workers' task records: a project run's recent work, read-only. */
  records: Pick<WorkerRecordStore, "recent" | "getById">;
  agentStore: AgentStore;
  projectsStore: Pick<ProjectsStore, "listActive">;
  /** A project's workers, for where its work is; none known when absent. */
  workersStore?: Pick<WorkersStore, "listByProject">;
  /** Available learned skills, read-only, so the dream can drop covered procedures. */
  learnedSkills?: Pick<LearnedSkillStore, "visible" | "getByName" | "shadowedNames">;
  /** Refreshes file skills before checking shadowed names, when wired. */
  refreshSkills?: () => Promise<void>;
  /** The dream's models in order: its route, then the fallbacks. */
  candidates: DreamCandidate[];
  /** The models paused now (model-pauses.ts); absent, none is skipped. */
  modelPauses?: ModelPauses;
  maxSteps?: number;
  /** The compaction threshold agents run to: a run acts while its
   *  conversation has room under it (dreamRoomTokens). */
  contextLimitTokens: number;
  /** How where the work is is read from git; the default runs it. */
  git?: GitClient;
  /** How the dream's shell runs a command; the default is the user's shell. */
  shellRunner?: ShellCommandRunner;
  /** The waits before a run's end the database refused is written again
   *  (FINISH_RETRY_DELAYS_MS); a test passes short ones. */
  finishRetryDelaysMs?: readonly number[];
  /** A step's SDK timeouts (MEMORY_DREAM_STEP_LLM_TIMEOUT) and how long its
   *  stream may go quiet (LLM_STREAM_IDLE_TIMEOUT_MS); a test passes short ones. */
  llmTimeout?: TimeoutConfiguration<ToolSet>;
  streamIdleTimeoutMs?: number;
}

export interface MemoryDreamRunResult {
  runId: string;
  trigger: string;
  phase: "user" | "project";
  projectId: string | null;
  processed: boolean;
  status: "succeeded" | "failed";
  candidateCount: number;
  actionCount: number;
  appliedCount: number;
  rejectedCount: number;
  failedCount: number;
}

interface DreamRunState {
  runId: string;
  trigger: string;
  partition: MemoryDreamPartition;
  applied: number;
  rejected: number;
  failed: number;
  actionCount: number;
  /** How large the conversation may grow while the run still acts. */
  roomTokens: number;
  /** A step started past roomTokens: every tool but write_brief is refused. */
  roomUsedUp: boolean;
  finished: boolean;
  finishReason: string;
  brief: string | null;
  /** The partition as this run knows it: each available memory's version
   *  when the run started, as the run's own writes left it. What anyone else
   *  writes meanwhile is the next run's: the run's writes are refused on a
   *  memory not at the version here, and the brief's digest is of this. */
  known: Map<string, string>;
  /** Cached available entries for this partition, kept in sync across applyAction
   *  writes so concurrent `read_entry` calls avoid redundant full-partition SQL
   *  reads and repeated lexical tokenization. */
  partitionEntries: Map<string, MemoryEntry>;
  orderedPartitionEntries: MemoryEntry[] | null;
  preparedContent: Map<string, PreparedContent>;
  /** What each step called, kept with the run (nothing shows it). */
  steps: DreamStepLog[];
}

export class MemoryDreamer {
  private readonly runStore: DreamRunStore;

  constructor(private options: MemoryDreamerOptions) {
    this.runStore = new DreamRunStore(options.db, options.finishRetryDelaysMs);
  }

  /** A partition needs a run when its entries are not what its brief was
   *  built from. Asked of every partition each tick: it reads the memories'
   *  ids and times, never the memories. */
  needsRun(partition: MemoryDreamPartition): boolean {
    const filter = partitionFilter(partition);
    const brief = this.options.memory.getBrief(filter.scope, filter.projectId);
    if (!brief) return this.options.memory.countAvailable(filter) > 0;
    const stamps = this.options.memory.availableStamps(filter);
    // An empty partition keeps no brief, whatever its digest: a run can store
    // one built from nothing it still held while someone added a memory, and
    // that memory can go too.
    return stamps.length === 0 || brief.inputDigest !== entriesDigest(stamps);
  }

  /** When a project's brief was built, while no worker of the project has
   *  spoken since: its brief is read where its workers are, so nothing has
   *  used it. Null for the user's memories, a project with no brief or no
   *  memories, or one a worker has worked in since. */
  unusedSinceBrief(partition: MemoryDreamPartition): number | null {
    if (partition.kind !== "project") return null;
    const filter = partitionFilter(partition);
    const brief = this.options.memory.getBrief(filter.scope, filter.projectId);
    if (!brief || this.options.memory.countAvailable(filter) === 0) return null;
    const builtAt = Date.parse(brief.builtAt);
    // Workers archived before the brief are not read: they have said nothing since.
    const spoke = this.options.agentStore.lastWorkerMessageAtInProject(partition.projectId, brief.builtAt);
    return spoke !== null && Date.parse(spoke) >= builtAt ? null : builtAt;
  }

  /** Where a project run looks at the project's files; for the user's run,
   *  every project's folder (its memories name things from any of them). */
  private async placesFor(partition: MemoryDreamPartition): Promise<string> {
    const projects = this.options.projectsStore.listActive();
    if (partition.kind === "user") return projectsFolders(projects);
    const project = projects.find((p) => p.id === partition.projectId);
    if (!project) return "";
    // A list it could not read costs the run its map, never the run.
    try {
      return await whereWorkIs({
        workingDir: project.workingDir,
        workers: this.options.workersStore?.listByProject(project.id) ?? [],
        now: Date.now(),
        ...(this.options.git ? { git: this.options.git } : {})
      });
    } catch {
      return "";
    }
  }

  /** The shell and read act as a manager's do (any path); the shell starts
   *  in the project's folder, or the home directory for the user's run. */
  private toolScopeFor(partition: MemoryDreamPartition): AgentScope {
    const projects = this.options.projectsStore.listActive();
    const own = partition.kind === "project" ? projects.find((p) => p.id === partition.projectId)?.workingDir : undefined;
    return { kind: "manager", managerDir: own ?? os.homedir(), projectWorkingDirs: projects.map((p) => p.workingDir) };
  }

  /** The user's memories a project run reads; none for the user's own run. */
  private userEntriesFor(partition: MemoryDreamPartition): MemoryEntry[] | null {
    return partition.kind === "project" ? this.options.memory.listAvailable({ scope: "user", projectId: null }) : null;
  }

  async run(trigger: string, partition: MemoryDreamPartition): Promise<MemoryDreamRunResult> {
    const filter = partitionFilter(partition);
    const memory = this.options.memory;
    const entries = memory.listAvailable(filter);
    const brief = memory.getBrief(filter.scope, filter.projectId);
    // At or after: a memory written in the millisecond the brief was built is
    // one the brief may not have seen.
    const changed = brief ? entries.filter((entry) => entry.updatedAt >= brief.builtAt) : entries;
    const archived = brief ? memory.listArchivedSince(filter, brief.builtAt) : [];
    const userEntries = this.userEntriesFor(partition);
    const runId = newId("drm");
    const startedAt = nowIso();
    const state: DreamRunState = {
      runId, trigger, partition, applied: 0, rejected: 0, failed: 0, actionCount: 0,
      roomTokens: dreamRoomTokens(this.options.contextLimitTokens), roomUsedUp: false, finished: false, finishReason: "", brief: null,
      known: new Map(entries.map((entry) => [entry.id, entry.updatedAt])),
      partitionEntries: new Map(entries.map((entry) => [entry.id, entry])),
      orderedPartitionEntries: entries,
      preparedContent: new Map(),
      steps: []
    };
    const result = (status: MemoryDreamRunResult["status"]): MemoryDreamRunResult => ({
      runId, trigger, phase: partition.kind, projectId: filter.projectId, processed: true, status,
      candidateCount: changed.length + archived.length, actionCount: state.actionCount,
      appliedCount: state.applied, rejectedCount: state.rejected, failedCount: state.failed
    });
    if (entries.length === 0) {
      memory.deleteBrief(filter.scope, filter.projectId);
      return { ...result("succeeded"), processed: false };
    }
    const candidates = this.dreamCandidates();
    if (candidates.length === 0) {
      return { ...result("failed"), processed: false };
    }
    const primary = candidates[0]!;
    this.runStore.insertRun({
      id: runId,
      trigger,
      partition,
      status: "running",
      provider: primary.provider ?? "",
      model: isAcpBackgroundCandidate(primary) ? primary.modelName : (primary.modelName ?? languageModelId(primary.model)),
      appliedCount: 0,
      startedAt,
      availableCountBefore: entries.length
    });
    const maxSteps = Math.max(1, Math.floor(this.options.maxSteps ?? DEFAULT_MAX_STEPS));
    const metadata = () => ({ actionCount: state.actionCount, rejectedCount: state.rejected, failedCount: state.failed, finishReason: state.finishReason || (state.finished ? "finished" : "step_budget_exhausted"), steps: state.steps });
    try {
      const recentWork = partition.kind === "project" ? this.options.records.recent(partition.projectId, { limit: OPENING_RECENT_WORK }) : [];
      const searched = memory.mostSearched(filter, new Date(Date.now() - OPENING_SEARCHED_MOST.days * 24 * 60 * 60 * 1000).toISOString(), OPENING_SEARCHED_MOST);
      const learnedSkills = await this.learnedSkillsFor(partition);
      await this.runDreamAgent(state, maxSteps, buildOpeningMessage({ brief, changed, archived, entries, userEntries, recentWork, searched, learnedSkills, places: await this.placesFor(partition) }));
      const after = memory.countAvailable(filter);
      // A partition left empty keeps no brief, whatever the run wrote; nor
      // does a project archived while the run went (its brief went with it).
      // Checked with nothing awaited before the brief is stored.
      const gone = after === 0
        || (partition.kind === "project" && !this.options.projectsStore.listActive().some((p) => p.id === partition.projectId));
      if (gone) memory.deleteBrief(filter.scope, filter.projectId);
      if (state.brief === null) {
        // The actions it applied stand; the brief it did not write stays the
        // old one (none, once the partition is empty), so the digest still
        // differs and the next tick runs again.
        await this.runStore.finishRun(runId, { status: "failed", appliedCount: state.applied, metadata: metadata(), error: new Error("the run ended without writing a brief"), availableCountAfter: after });
        return result("failed");
      }
      if (gone) {
        await this.runStore.finishRun(runId, { status: "succeeded", appliedCount: state.applied, metadata: metadata(), availableCountAfter: after });
        return result("succeeded");
      }
      // The digest is of what the run knew, and builtAt is when it started: a
      // memory someone wrote meanwhile makes the digest differ, so the next run
      // sees it among what changed.
      const inputDigest = entriesDigest([...state.known].map(([id, updatedAt]) => ({ id, updatedAt })));
      memory.putBrief({ scope: filter.scope, projectId: filter.projectId, content: state.brief, inputDigest, builtAt: startedAt });
      // Kept with the run, so its detail can show the brief and the one before.
      await this.runStore.finishRun(runId, { status: "succeeded", appliedCount: state.applied, metadata: { ...metadata(), brief: state.brief }, availableCountAfter: after });
      return result("succeeded");
    } catch (error) {
      // The model failed, or the store did: the actions it applied stand and
      // are counted, the run is recorded failed, and the next partition still
      // gets its turn.
      console.warn(`[mandate] memory dream ${partition.kind} failed: ${errorText(error)}`);
      state.finishReason = error instanceof MemoryDreamStepError ? "model_error" : "store_error";
      // The failure is recorded whether or not the cleanup works.
      let left: number | null = null;
      try {
        left = memory.countAvailable(filter);
        if (left === 0) memory.deleteBrief(filter.scope, filter.projectId);
      } catch (cleanup) {
        console.warn(`[mandate] memory dream ${partition.kind} cleanup failed: ${errorText(cleanup)}`);
      }
      await this.runStore.finishRun(runId, { status: "failed", appliedCount: state.applied, metadata: metadata(), error, availableCountAfter: left });
      return result("failed");
    }
  }

  private async runDreamAgent(state: DreamRunState, maxSteps: number, opening: string): Promise<void> {
    const candidates = this.dreamCandidates();
    let activeImageCandidate: ImageCapableCandidate | undefined = candidates[0];
    const registry = this.buildToolRegistry(state, () => activeImageCandidate);
    const dispatcher = new ToolDispatcher(registry);
    const activeProjects = this.options.projectsStore.listActive().map(({ id, name }) => ({ id, name }));
    const systemPrompt = buildDreamSystemPrompt(state.partition, activeProjects, state.roomTokens);
    const segments = splitCandidateSegments<RecordedLlmCandidate>(candidates);
    const pauses = this.options.modelPauses;
    const skipped: Array<{ model: string; until: string }> = [];
    const fallbackOrigin: { current: FallbackOrigin | null } = { current: null };

    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
      const segment = segments[segIdx]!;
      const hasLaterSegment = segIdx < segments.length - 1;
      const hasLaterUnpaused = hasUnpausedCandidateAfter(segments, segIdx, pauses);

      if (segment.kind === "native") {
        const pausedList = segment.candidates.map((c) => candidatePausedUntil(pauses, c));
        if (hasLaterUnpaused && pausedList.every((p) => p !== null)) {
          for (const p of pausedList) if (p) skipped.push(p);
          continue;
        }
        activeImageCandidate = segment.candidates[0];
        const outcome = await this.runNativeDreamSegment({
          state,
          maxSteps,
          opening,
          systemPrompt,
          registry,
          dispatcher,
          segment,
          hasLaterSegment,
          hasLaterUnpaused,
          priorSkipped: skipped,
          fallbackOrigin
        });
        if (outcome === "fallback") continue;
        return;
      }

      const paused = candidatePausedUntil(pauses, segment.candidate);
      if (paused && hasLaterUnpaused) {
        skipped.push(paused);
        continue;
      }
      activeImageCandidate = segment.candidate;
      const outcome = await this.runAcpDreamSegment({
        state,
        maxSteps,
        opening,
        systemPrompt,
        registry,
        dispatcher,
        segment,
        hasLaterSegment,
        hasLaterUnpaused,
        priorSkipped: skipped,
        fallbackOrigin
      });
      if (outcome === "fallback") continue;
      return;
    }
  }

  private async runNativeDreamSegment(input: {
    state: DreamRunState;
    maxSteps: number;
    opening: string;
    systemPrompt: string;
    registry: ToolRegistry;
    dispatcher: ToolDispatcher;
    segment: Extract<CandidateSegment<RecordedLlmCandidate>, { kind: "native" }>;
    hasLaterSegment: boolean;
    hasLaterUnpaused: boolean;
    priorSkipped: ReadonlyArray<{ model: string; until: string }>;
    fallbackOrigin: { current: FallbackOrigin | null };
  }): Promise<"done" | "fallback"> {
    const { state, maxSteps, opening, systemPrompt, registry, dispatcher, segment } = input;
    const system = cachedSystemMessage(systemPrompt);
    const history: RecordedTurn[] = [{ message: { role: "user", content: opening } }];
    const messagesFor = (candidate: RecordedLlmCandidate): ModelMessage[] => renderRecordedMessages(history, candidate);
    const stepsBefore = state.steps.length;
    const mutated = () => state.actionCount > 0 || state.brief !== null;

    for (let step = 1; step <= maxSteps; step += 1) {
      const started = Date.now();
      // Every step is kept: one that calls nothing, and one that fails, too.
      const log: DreamStepLog = { step, tools: [] };
      state.steps.push(log);

      let collected: RecordedStepResult;
      const canFallbackSegment = input.hasLaterSegment && !mutated();
      try {
        collected = await runRecordedLlmStep({
          candidates: segment.candidates,
          modelPauses: this.options.modelPauses,
          ...(canFallbackSegment ? { hasExternalFallback: true } : {}),
          ...(canFallbackSegment && input.hasLaterUnpaused ? { hasExternalUnpaused: true } : {}),
          ...(segment.startIndex > 0 ? { candidateIndexOffset: segment.startIndex } : {}),
          ...(input.priorSkipped.length > 0 ? { priorSkipped: input.priorSkipped } : {}),
          fallbackOrigin: input.fallbackOrigin,
          record: { purpose: "memory_dream", scopeType: "memory", scopeId: "global" },
          metadata: {
            runId: state.runId,
            trigger: state.trigger,
            step,
            maxSteps
          },
          system,
          messagesFor,
          cacheKey: state.runId,
          tools: registry.tools,
          llmTimeout: this.options.llmTimeout,
          streamIdleTimeoutMs: this.options.streamIdleTimeoutMs
        });
      } catch (error) {
        if (canFallbackSegment && !isNonFallbackLlmError(error)) {
          state.steps.length = stepsBefore;
          state.roomUsedUp = false;
          return "fallback";
        }
        log.failed = true;
        const latencyMs = Date.now() - started;
        throw new MemoryDreamStepError({
          cause: error,
          runId: state.runId,
          trigger: state.trigger,
          step,
          maxSteps,
          latencyMs
        });
      }

      history.push(recordedStepTurn(collected));
      if (collected.toolCalls.length === 0) {
        state.finished = true;
        state.finishReason ||= collected.text.trim() ? "assistant_stopped" : "assistant_stopped_empty";
        return "done";
      }
      // The conversation this step read: once it is past the room, the
      // run only writes its brief.
      if ((collected.usage.contextPromptTokens ?? collected.usage.promptTokens) >= state.roomTokens) state.roomUsedUp = true;

      for (const call of collected.toolCalls) {
        const dispatched = state.roomUsedUp && call.toolName !== "write_brief"
          ? { result: { status: "rejected", error: ROOM_USED_UP } }
          : await dispatcher.dispatch(call, {
            threadId: state.runId,
            wakeId: state.runId,
            scope: this.toolScopeFor(state.partition)
          });
        if (!dispatched.isError && isToolImageResultContent(dispatched.result)) {
          // An image read: each model gets the picture as it can take it.
          history.push(await toolImageTurn(call, dispatched.result));
          log.tools.push(toolLog(call, dispatched, { type: "text" as const, value: dispatched.result.message }));
          continue;
        }
        const output = toolOutput(dispatched);
        history.push({ message: toolResultMessage(call, output) });
        log.tools.push(toolLog(call, dispatched, output));
      }

      if (state.finished) return "done";
    }
    return "done";
  }

  private async runAcpDreamSegment(input: {
    state: DreamRunState;
    maxSteps: number;
    opening: string;
    systemPrompt: string;
    registry: ToolRegistry;
    dispatcher: ToolDispatcher;
    segment: Extract<CandidateSegment<RecordedLlmCandidate>, { kind: "acp" }>;
    hasLaterSegment: boolean;
    hasLaterUnpaused: boolean;
    priorSkipped: ReadonlyArray<{ model: string; until: string }>;
    fallbackOrigin: { current: FallbackOrigin | null };
  }): Promise<"done" | "fallback"> {
    const { state, maxSteps, opening, systemPrompt, registry, dispatcher, segment } = input;
    const started = Date.now();
    const stepsBefore = state.steps.length;
    const mutated = () => state.actionCount > 0 || state.brief !== null;
    const toolScope = this.toolScopeFor(state.partition);
    const defaultCwd = toolScope.kind === "manager" ? toolScope.managerDir : os.homedir();
    const pauses = this.options.modelPauses;
    const totalTimeoutMs =
      typeof this.options.llmTimeout === "number"
        ? this.options.llmTimeout
        : this.options.llmTimeout?.totalMs ?? DEFAULT_ACP_DREAM_TOTAL_TIMEOUT_MS;

    try {
      const outcome = await runLlmCandidates({
        candidates: [segment.candidate],
        ...(input.hasLaterSegment ? { hasExternalFallback: true } : {}),
        ...(pauses
          ? {
              pauses: {
                record: pauses,
                modelOf: (candidate: AcpBackgroundCandidate) => candidate.recorder.modelRef(),
                ...(input.hasLaterUnpaused ? { hasExternalUnpaused: true } : {}),
                fallbackScope: fallbackScopeForRecordedCall({
                  purpose: "memory_dream",
                  scopeType: "memory",
                  scopeId: "global"
                }),
                fallbackOrigin: input.fallbackOrigin
              }
            }
          : {}),
        onFailure: () => (mutated() ? "throw" : undefined),
        attempt: async (candidate, at) => {
          state.steps.length = stepsBefore;
          state.roomUsedUp = false;
          const routeAt = {
            ...at,
            candidateIndex: segment.startIndex + at.candidateIndex,
            ...(input.priorSkipped.length > 0 ? { skipped: [...input.priorSkipped] } : {})
          };
          return candidate.runner.run({
            runId: `${state.runId}_acp_${segment.startIndex}_${at.attempt}`,
            target: candidate.target,
            cwd: candidate.cwd ?? defaultCwd,
            system: systemPrompt,
            prompt: opening,
            purpose: "memory_dream",
            scopeType: "memory",
            scopeId: "global",
            metadata: {
              runId: state.runId,
              trigger: state.trigger,
              maxSteps,
              ...llmAttemptMetadata(routeAt, {
                provider: candidate.provider,
                model: candidate.modelName
              })
            },
            idleTimeoutMs: this.options.streamIdleTimeoutMs ?? ACP_STREAM_IDLE_TIMEOUT_MS,
            totalTimeoutMs,
            failOnCutOff: true,
            onUsage: (inputTokens) => {
              if (inputTokens >= state.roomTokens) state.roomUsedUp = true;
            },
            recorder: candidate.recorder,
            tools: {
              definitions: registry.definitions,
              dispatcher: filterDispatcherImagesForAcp(dispatcher, candidate),
              toolScope,
              maxSteps,
              allowOnStepLimit: (call) => call.toolName === "write_brief",
              beforeToolCall: (call) => {
                if (state.finished) return "the run has finished";
                if (state.roomUsedUp && call.toolName !== "write_brief") return ROOM_USED_UP;
                return null;
              },
              isComplete: () => state.finished,
              onToolExecuted: (event) => {
                const dispatched: { result?: unknown; isError?: boolean; error?: string } =
                  "isError" in event.outcome ? event.outcome : { result: event.outcome.result };
                const output = !dispatched.isError && isToolImageResultContent(dispatched.result)
                  ? { type: "text" as const, value: dispatched.result.message }
                  : toolOutput(dispatched);
                const entry = toolLog(event.call, dispatched, output);
                const stepNo = stepsBefore + event.step;
                const last = state.steps[state.steps.length - 1];
                if (last && last.step === stepNo && !last.failed) {
                  last.tools.push(entry);
                } else {
                  state.steps.push({ step: stepNo, tools: [entry] });
                }
              }
            }
          });
        }
      });

      if (!state.finished) {
        if (outcome.stepLimitHit) {
          if (outcome.stepLimitKind === "tool_call") {
            state.finishReason ||= "tool_call_budget_exhausted";
          }
        } else {
          state.finished = true;
          state.finishReason ||= outcome.text.trim() ? "assistant_stopped" : "assistant_stopped_empty";
        }
      }
      return "done";
    } catch (error) {
      if (state.finished && state.brief !== null) {
        return "done";
      }
      if (input.hasLaterSegment && !mutated() && !isNonFallbackLlmError(error)) {
        state.steps.length = stepsBefore;
        state.roomUsedUp = false;
        return "fallback";
      }
      const step = state.steps.length + 1;
      state.steps.push({ step, tools: [], failed: true });
      throw new MemoryDreamStepError({
        cause: error,
        runId: state.runId,
        trigger: state.trigger,
        step,
        maxSteps,
        latencyMs: Date.now() - started
      });
    }
  }

  /** The candidates, each named: a native model given without its name is named
   *  by its own id. */
  private dreamCandidates(): DreamCandidate[] {
    return this.options.candidates.map((candidate) => (
      isAcpBackgroundCandidate(candidate) || candidate.modelName
        ? candidate
        : { ...candidate, modelName: languageModelId(candidate.model) }
    ));
  }
  private buildToolRegistry(state: DreamRunState, activeCandidate: () => ImageCapableCandidate | undefined): ToolRegistry {
    const memory = this.options.memory;
    const filter = partitionFilter(state.partition);
    const registry = new ToolRegistry();
    const tools: ToolDefinition[] = [
      {
        name: "list_entries",
        description:
          "List this partition's available memories, one line each. All initial memories are already included in full in the opening message, so do not call this at the start of a run — use it only to re-check after applying actions or to filter by type.",
        parameters: LIST_SCHEMA,
        handler: async (input) => {
          const { type } = LIST_SCHEMA.parse(input);
          return {
            entries: memory.listAvailable({ ...filter, ...(type ? { type } : {}) }).map((entry) => ({
              id: entry.id, type: entry.type, source: entry.source, ...statedOf(entry), updated: describeAge(entry.updatedAt),
              content: entry.content.length > 300 ? `${entry.content.slice(0, 300)}…` : entry.content
            }))
          };
        }
      },
      {
        name: "search_memory",
        description: "Search this partition's memories for duplicates, contradictions or related entries.",
        parameters: SEARCH_SCHEMA,
        handler: async (input) => {
          const args = SEARCH_SCHEMA.parse(input);
          const results = await memory.search({
            query: args.query,
            ...(filter.scope === "project" ? { projectId: filter.projectId } : { scope: "user" as const }),
            maxResults: args.maxResults ?? 10
          });
          return {
            memories: results.map((r) => ({
              id: r.entry.id, type: r.entry.type, source: r.entry.source, ...statedOf(r.entry), updated: describeAge(r.entry.updatedAt),
              content: r.entry.content
            }))
          };
        }
      },
      {
        name: "read_entry",
        description: "Read one memory whole, the memories most like it, the conversation it came from, and what earlier runs did to it. It also opens a task record from the recent work list, whole.",
        parameters: READ_SCHEMA,
        handler: async (input) => {
          const { memoryId } = READ_SCHEMA.parse(input);
          const entry = await memory.get(memoryId);
          if (!entry) {
            // A task record of this project: read-only history beside its worker's plan.
            const record = this.options.records.getById(memoryId);
            if (record && state.partition.kind === "project" && record.projectId === state.partition.projectId) {
              return { record: { id: record.id, worker: record.workerName, updated: describeAge(record.updatedAt), content: record.content } };
            }
          }
          if (!entry || !partitionContains(entry, state.partition)) throw new Error(`memory not in this partition: ${memoryId}`);
          const vectors = memory.availableVectors();
          const similar = await this.findSimilarInPartition(state, entry, vectors);
          return {
            memory: { ...entry, metadata: withoutKeptVersion(entry.metadata), ...statedOf(entry), updated: describeAge(entry.updatedAt) },
            similar: similar.map((s) => ({ id: s.id, type: s.type, source: s.source, createdAt: s.createdAt, updatedAt: s.updatedAt, content: s.content })),
            sources: this.sourceMessagesFor(entry).map(formatSourceMessage),
            history: this.runStore.actionsOn(entry.id)
          };
        }
      },
      ...(this.options.learnedSkills
        ? [{
          name: "read_skill",
          description: "Read an available learned skill's full text so you can verify whether it already covers procedural steps in a memory.",
          parameters: READ_SKILL_SCHEMA,
          handler: async (input: unknown) => {
            const { name } = READ_SKILL_SCHEMA.parse(input);
            await this.options.refreshSkills?.();
            const store = this.options.learnedSkills!;
            const skill = store.getByName(name.trim());
            if (!skill || skill.status !== "available" || store.shadowedNames().has(skill.name)) {
              throw new Error("There is no available learned skill by that name.");
            }
            if (!skillInPartitionReach(skill, state.partition)) {
              throw new Error("This skill is outside this partition's reach.");
            }
            return {
              name: skill.name,
              scope: learnedSkillReachScope(skill),
              description: skill.description,
              body: skill.body
            };
          }
        }]
        : []),
      {
        name: "apply_action",
        description: "Validate and apply one action. Returns applied, or rejected with the reason.",
        parameters: ACTION_SCHEMA,
        handler: async (input) => this.applyAction(state, ACTION_SCHEMA.parse(input))
      },
      {
        name: "write_brief",
        description: "Write this partition's brief, last: it ends the run. Refused when it is over its byte limit; then shorten it and call again.",
        parameters: BRIEF_SCHEMA,
        handler: async (input) => {
          const { content, summary } = BRIEF_SCHEMA.parse(input);
          if (state.finished) throw new Error("the run has finished");
          const error = briefRejection(content, state.partition);
          if (error) throw new Error(error);
          state.brief = content.trim();
          state.finished = true;
          state.finishReason = summary ? `finished: ${summary}` : "finished";
          return { ok: true, bytes: briefBytes(content), applied: state.applied, rejected: state.rejected };
        }
      }
    ];
    // To look at a project's files: an agent's own shell and read.
    const look = [
      createBashTool({ ...(this.options.shellRunner ? { runner: this.options.shellRunner } : {}), scope: "dream" }),
      buildReadFileTool({
        images: {
          supportsImages: () => activeCandidate()?.supportsImageInput !== false,
          supportsToolResultImages: () => activeCandidate()?.supportsToolResultImages !== false
        }
      })
    ] as ToolDefinition[];
    for (const tool of [...tools, ...look]) registry.register(tool);
    return registry;
  }

  private async applyAction(state: DreamRunState, action: z.infer<typeof ACTION_SCHEMA>) {
    if (state.finished) return { status: "rejected", error: "the run has finished" };
    state.actionCount += 1;
    const memory = this.options.memory;
    const entry = await memory.get(action.memoryId);
    // Each action reads only its own fields: a target is a merge's. Another
    // action that names one (the model fills it with something) acts on its
    // own memory alone, and the named memory does not hold it back.
    const target = mergeTarget(action) ? await memory.get(mergeTarget(action)!) : null;
    const activeProjectIds = new Set(this.options.projectsStore.listActive().map((p) => p.id));
    const refuse = (error: string) => {
      state.rejected += 1;
      this.runStore.recordAction(state.runId, action, { status: "rejected", before: entry, after: entry, reason: action.reason, source: actionText(action), error });
      return { status: "rejected", memoryId: action.memoryId, actionType: action.type, error };
    };
    const rejection = dreamActionRejection(action, {
      entry, target, partition: state.partition, activeProjectIds,
      isRecord: (id) => this.options.records.getById(id) !== null
    });
    if (rejection) return refuse(rejection);
    // Written only at the version this run knows: a memory someone changed or
    // added since the run started (no version here, so never a match) is the
    // next run's to curate.
    const touched = [entry!, ...(target ? [target] : [])];
    const expected = touched.map((m) => ({ id: m.id, updatedAt: state.known.get(m.id) ?? "" }));
    const leftForNext = `${touched.map((m) => m.id).join(" or ")} changed during this run: leave it to the next run`;
    const stamp = { dreamRunId: state.runId, dreamReason: action.reason };
    type Written = { after: MemoryEntry; produced: MemoryEntry[] };
    let written: Written | null;
    const change = (tx: MemoryWriteTx): Written => {
      switch (action.type) {
        case "merge": {
          const after = tx.archive(entry!.id, { ...stamp, mergedInto: target!.id });
          const kept = tx.update({
            id: target!.id,
            ...(action.content ? { content: action.content } : {}),
            metadata: { ...(target!.metadata ?? {}), dreamMergedMemoryIds: [...stringArray(target!.metadata?.dreamMergedMemoryIds), entry!.id] }
          });
          return { after, produced: [after, kept] };
        }
        case "update": {
          const after = tx.update({ id: entry!.id, content: action.content, ...(action.entryType ? { type: action.entryType } : {}), metadata: { ...(entry!.metadata ?? {}), ...stamp } });
          return { after, produced: [after] };
        }
        case "archive": {
          const after = tx.archive(entry!.id, stamp);
          return { after, produced: [after] };
        }
        case "move": {
          const after = tx.update({ id: entry!.id, scope: action.scope, projectId: action.scope === "project" ? action.projectId : null, metadata: { ...(entry!.metadata ?? {}), ...stamp } });
          return { after, produced: [after] };
        }
        case "split": {
          const parts = (action.parts ?? []).map((content) => tx.remember({
            scope: entry!.scope, projectId: entry!.projectId, workerId: entry!.workerId, type: entry!.type,
            source: entry!.source, content, sourceThreadId: entry!.sourceThreadId, sourceMessageId: entry!.sourceMessageId,
            // The user's words, and when they said them, go with each part.
            ...(entry!.source === "user" ? { userQuote: entry!.userQuote } : {}),
            metadata: { splitFrom: entry!.id, dreamRunId: state.runId, ...(entry!.source === "user" ? { statedAt: userStatedAt(entry!) } : {}) }
          }));
          const after = tx.archive(entry!.id, { ...stamp, splitInto: parts.map((part) => part.id) });
          return { after, produced: [after, ...parts] };
        }
      }
    };
    try {
      // Recorded in the write that makes the change: the new text's
      // embedding (network calls) comes after it commits, and a restart there
      // leaves no change without its record.
      written = await memory.writeIfUnchanged(expected, (tx): Written => {
        const done = change(tx);
        this.runStore.recordAction(state.runId, action, { status: "applied", before: entry, after: done.after, reason: action.reason, source: actionText(action) });
        return done;
      });
    } catch (error) {
      // Rolled back: nothing of it was written.
      state.failed += 1;
      this.runStore.recordAction(state.runId, action, { status: "failed", before: entry, after: entry, reason: action.reason, source: actionText(action), error });
      return { status: "failed", memoryId: action.memoryId, actionType: action.type, error: errorText(error) };
    }
    if (!written) return refuse(leftForNext);
    state.applied += 1;
    for (const version of written.produced) {
      if (version.status === "available" && partitionContains(version, state.partition)) {
        state.known.set(version.id, version.updatedAt);
        state.partitionEntries.set(version.id, version);
      } else {
        state.known.delete(version.id);
        state.partitionEntries.delete(version.id);
      }
      state.orderedPartitionEntries = null;
    }
    return { status: "applied", memoryId: action.memoryId, actionType: action.type };
  }

  private preparedContentFor(state: DreamRunState, content: string): PreparedContent {
    let prepared = state.preparedContent.get(content);
    if (!prepared) {
      prepared = prepareContentForComparison(content);
      state.preparedContent.set(content, prepared);
    }
    return prepared;
  }

  private async findSimilarInPartition(
    state: DreamRunState,
    entry: MemoryEntry,
    vectors: ReadonlyMap<string, ArrayLike<number>> | null
  ): Promise<MemoryEntry[]> {
    // Reconcile against live partition stamps (id + updatedAt only) so external
    // archive/edit/insert writes made while this dream runs are reflected without
    // re-reading full rows or rebuilding unchanged PreparedContent entries.
    const stamps = this.options.memory.availableStamps(partitionFilter(state.partition));
    const liveIds = new Set<string>();
    let changed = false;
    for (const stamp of stamps) {
      liveIds.add(stamp.id);
      const cached = state.partitionEntries.get(stamp.id);
      if (!cached || cached.updatedAt !== stamp.updatedAt) {
        const fresh =
          stamp.id === entry.id && entry.status === "available" && entry.updatedAt === stamp.updatedAt
            ? entry
            : await this.options.memory.get(stamp.id);
        if (fresh && fresh.status === "available" && partitionContains(fresh, state.partition)) {
          state.partitionEntries.set(fresh.id, fresh);
          changed = true;
        } else if (cached) {
          state.partitionEntries.delete(stamp.id);
          changed = true;
        }
      }
    }
    for (const cachedId of state.partitionEntries.keys()) {
      if (!liveIds.has(cachedId)) {
        state.partitionEntries.delete(cachedId);
        changed = true;
      }
    }
    if (changed || !state.orderedPartitionEntries) {
      state.orderedPartitionEntries = Array.from(state.partitionEntries.values()).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt)
      );
    }
    const candidates = state.orderedPartitionEntries;
    const preparedEntry = this.preparedContentFor(state, entry.content);
    const similar: MemoryEntry[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (i > 0 && (i & 255) === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const other = candidates[i]!;
      if (other.id === entry.id) continue;
      if (
        arePossibleDuplicatesPrepared(
          entry,
          other,
          preparedEntry,
          this.preparedContentFor(state, other.content),
          vectors
        )
      ) {
        similar.push(other);
        if (similar.length >= SIMILAR_LIMIT) break;
      }
    }
    return similar;
  }

  private sourceMessagesFor(entry: MemoryEntry): AgentMessage[] {
    const message = entry.sourceMessageId ? this.options.agentStore.getMessageById(entry.sourceMessageId) : null;
    // A system row is for people (a failed turn's line) or is the prompt:
    // neither is a source of what the agent learned.
    return message && message.role !== "system" ? [message] : [];
  }

  private async learnedSkillsFor(partition: MemoryDreamPartition): Promise<DreamLearnedSkillLine[]> {
    const store = this.options.learnedSkills;
    if (!store) return [];
    await this.options.refreshSkills?.();
    const shadowed = store.shadowedNames();
    const skills = store.visible({ projectIds: partition.kind === "project" ? [partition.projectId] : [] })
      .filter((skill) => !shadowed.has(skill.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    return skills.map((skill) => ({
      name: skill.name,
      scope: learnedSkillReachScope(skill),
      description: skill.description
    }));
  }
}
