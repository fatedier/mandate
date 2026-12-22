import type { AgentStore, AgentThread, AgentWake, WakeFailureContent } from "./agent-store.js";
import { OUTPUT_LIMIT_STOPPED } from "./output-limit.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { ManagerThreadDto, ThreadWorkerRefDto } from "../../../shared/api/agents.js";
import type { DutySummaryDto } from "../../../shared/api/schedules.js";
import type { WorkersStore } from "../workers/workers-store.js";
import type { ProjectsStore } from "../projects/projects-store.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";

const FALLBACK_TITLE_CHARS = 60;
const MAX_TITLE_CHARS = 80;

/** One line, trimmed, 1–80 characters; null otherwise. */
export function normalizeThreadTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.replace(/\s+/g, " ").trim();
  if (title.length === 0 || title.length > MAX_TITLE_CHARS) return null;
  return title;
}

/** The workers a thread owns: its active ones, or with `archived` its
 *  archived ones, newest first. */
export function threadWorkerRefs(
  deps: { workers: Pick<WorkersStore, "listActiveOwnedBy" | "listArchivedOwnedBy">; projects: Pick<ProjectsStore, "getById">; agentStore: Pick<AgentStore, "latestMainThreadId"> },
  threadId: string,
  archived: boolean
): ThreadWorkerRefDto[] {
  const rows = archived ? deps.workers.listArchivedOwnedBy(threadId) : deps.workers.listActiveOwnedBy(threadId);
  return rows.map((worker) => ({
    workerId: worker.id,
    name: worker.name,
    projectId: worker.projectId,
    projectName: deps.projects.getById(worker.projectId)?.name ?? "",
    workerThreadId: deps.agentStore.latestMainThreadId("worker", worker.id),
    archivedAt: worker.archivedAt
  }));
}

/** The title a person sees: stored, else the first user line (≤60 + "…"), else "New thread". */
export function threadDisplayTitle(agentStore: Pick<AgentStore, "getThreadById" | "firstUserLine">, threadId: string): string {
  const t = agentStore.getThreadById(threadId);
  if (t?.title) return t.title;
  return untitledFallback(agentStore.firstUserLine(threadId)) ?? "New thread";
}

function threadDisplayTitleFor(agentStore: Pick<AgentStore, "firstUserLine">, thread: Pick<AgentThread, "id" | "title">): string {
  if (thread.title) return thread.title;
  return untitledFallback(agentStore.firstUserLine(thread.id)) ?? "New thread";
}

/** What a thread nobody named is called by its first line: cut short when
 *  long; null without one. */
export function untitledFallback(line: string | null): string | null {
  if (!line) return null;
  return line.length > FALLBACK_TITLE_CHARS ? `${line.slice(0, FALLBACK_TITLE_CHARS)}…` : line;
}

type Result = ManagerThreadDto | { error: string };

/** What a failed turn ended on, as its thread shows it: the error, or why
 *  it stopped short; null for a turn that did not fail. */
export function wakeFailureText(agentStore: Pick<AgentStore, "wakeFailureStatus">, wake: AgentWake): string | null {
  return wake.status === "error" ? wake.errorMessage : wakeStopReason(agentStore, wake);
}

/** Why the turn stopped short of finishing, when it did: null for an error,
 *  which is a failure but not a stop. */
function wakeStopReason(
  agentStore: Pick<AgentStore, "wakeFailureStatus">,
  wake: AgentWake,
  preloadedFailureStatus?: WakeFailureContent["status"] | null
): string | null {
  if (wake.status === "stuck") return wake.errorMessage ?? "Stopped.";
  if (wake.status === "finished") {
    const status = preloadedFailureStatus !== undefined ? preloadedFailureStatus : agentStore.wakeFailureStatus(wake.id);
    if (status === "cut_off") return OUTPUT_LIMIT_STOPPED;
  }
  return null;
}

/** Slim manager-thread projection for `threadStatusSnapshot`: carries only the
 *  fields the attention rule reads, skipping unused DTO queries (`lastVisibleSeq`,
 *  `duty`, `labels`, `projects`). */
export interface ManagerThreadStatusInput {
  id: string;
  title: string;
  running: boolean;
  failed: boolean;
  stopReason: string | null;
  failureErrorMessage: string | null;
  questions: ManagerThreadDto["questions"];
}

export class ManagerThreadService {
  constructor(private readonly deps: {
    agentStore: AgentStore;
    sse?: Pick<AgentSseEmitter, "emit">;
    isRunning?: (threadId: string) => boolean;
    /** A thread's duty (its schedules and level); absent, no thread is on duty. */
    dutySummary?: (threadId: string) => DutySummaryDto | null;
    /** The projects a thread's workers ran in, by name; absent, none is said. */
    projects?: (threadId: string) => readonly string[];
  }) {}

  dto(threadId: string): ManagerThreadDto | null {
    const t = this.deps.agentStore.getThreadById(threadId);
    if (!t || t.scope !== "manager") return null;
    return this.dtoForThread(t);
  }

  private dtoForThread(
    t: AgentThread,
    preloaded?: {
      latestWake?: AgentWake | null;
      failureStatus?: WakeFailureContent["status"] | null;
      lastActivityAt?: string | null;
      questions?: ManagerThreadDto["questions"];
    }
  ): ManagerThreadDto {
    const latest = preloaded && "latestWake" in preloaded
      ? preloaded.latestWake ?? null
      : this.deps.agentStore.getLatestWakeForThread(t.id);
    const stopReason = latest
      ? wakeStopReason(this.deps.agentStore, latest, preloaded?.failureStatus)
      : null;
    const lastActivityAt = preloaded && "lastActivityAt" in preloaded
      ? (preloaded.lastActivityAt ?? t.createdAt)
      : (this.deps.agentStore.lastActivityAt(t.id) ?? t.createdAt);
    return {
      id: t.id,
      title: threadDisplayTitleFor(this.deps.agentStore, t),
      named: t.title !== null,
      createdAt: t.createdAt,
      lastActivityAt,
      lastVisibleSeq: this.deps.agentStore.lastVisibleSeq(t.id),
      seenSeq: t.seenSeq,
      running: this.deps.isRunning?.(t.id) ?? (latest?.status === "running" || Boolean(this.deps.agentStore.getRunningWakeForThread(t.id))),
      // A turn that ended in an error, stopped repeating a failing call, or
      // stopped on replies that kept being cut off: the thread itself broke.
      failed: latest?.status === "error" || stopReason !== null,
      stopReason,
      questions: preloaded?.questions ?? this.deps.agentStore.openQuestions(t.id),
      archivedAt: t.archivedAt,
      duty: this.deps.dutySummary?.(t.id) ?? null,
      longLived: Boolean(t.longLived),
      labels: this.deps.agentStore.threadLabels(t.id),
      projects: [...(this.deps.projects?.(t.id) ?? [])]
    };
  }

  private preloadOpenThreads(): {
    open: AgentThread[];
    latestWakes: Map<string, AgentWake>;
    failureStatuses: Map<string, WakeFailureContent["status"]>;
    lastActivityAts: Map<string, string>;
    questionsByThread: Map<string, ManagerThreadDto["questions"]>;
  } {
    const open = this.deps.agentStore.listOpenManagerThreads();
    if (open.length === 0) {
      return { open, latestWakes: new Map(), failureStatuses: new Map(), lastActivityAts: new Map(), questionsByThread: new Map() };
    }
    const ids = open.map((t) => t.id);
    const latestWakes = this.deps.agentStore.getLatestWakesForThreads(ids);
    const finishedWakeIds: string[] = [];
    for (const wake of latestWakes.values()) {
      if (wake.status === "finished") finishedWakeIds.push(wake.id);
    }
    const failureStatuses = this.deps.agentStore.wakeFailureStatuses(finishedWakeIds);
    const lastActivityAts = this.deps.agentStore.lastActivityAts(ids);
    const questionsByThread = this.deps.agentStore.openQuestionsMany(ids);
    return { open, latestWakes, failureStatuses, lastActivityAts, questionsByThread };
  }

  list(): ManagerThreadDto[] {
    // Newest activity first; a tie (two threads opened in one millisecond)
    // puts the later-created first, as latestManagerThread() picks it.
    const { open, latestWakes, failureStatuses, lastActivityAts, questionsByThread } = this.preloadOpenThreads();
    return open
      .map((t, created) => {
        const latest = latestWakes.get(t.id) ?? null;
        return {
          dto: this.dtoForThread(t, {
            latestWake: latest,
            failureStatus: latest ? (failureStatuses.get(latest.id) ?? null) : null,
            lastActivityAt: lastActivityAts.get(t.id) ?? null,
            questions: questionsByThread.get(t.id) ?? []
          }),
          created
        };
      })
      .sort((a, b) => b.dto.lastActivityAt.localeCompare(a.dto.lastActivityAt) || b.created - a.created)
      .map((t) => t.dto);
  }

  /** Slim, bulk-loaded projection for `threadStatusSnapshot` in the same
   *  newest-activity-first order as `list()`. */
  listForStatus(): ManagerThreadStatusInput[] {
    const { open, latestWakes, failureStatuses, lastActivityAts, questionsByThread } = this.preloadOpenThreads();
    return open
      .map((t, created) => {
        const latest = latestWakes.get(t.id) ?? null;
        const stopReason = latest
          ? wakeStopReason(this.deps.agentStore, latest, failureStatuses.get(latest.id) ?? null)
          : null;
        const lastActivityAt = lastActivityAts.get(t.id) ?? t.createdAt;
        return {
          lastActivityAt,
          created,
          item: {
            id: t.id,
            title: threadDisplayTitleFor(this.deps.agentStore, t),
            running: this.deps.isRunning?.(t.id) ?? (latest?.status === "running" || Boolean(this.deps.agentStore.getRunningWakeForThread(t.id))),
            failed: latest?.status === "error" || stopReason !== null,
            stopReason,
            failureErrorMessage: latest?.errorMessage ?? null,
            questions: questionsByThread.get(t.id) ?? []
          } satisfies ManagerThreadStatusInput
        };
      })
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.created - a.created)
      .map((entry) => entry.item);
  }

  /** Opened through the API: a title given here is the user's. */
  create(title: string | null = null, options: { longLived?: boolean } = {}): ManagerThreadDto {
    // Published by startManagerThreadBroadcast, as every new thread is.
    const t = this.deps.agentStore.createManagerThread(title, { titleByUser: true, longLived: options.longLived === true });
    return this.dto(t.id)!;
  }

  rename(threadId: string, raw: unknown): Result {
    const open = this.open(threadId);
    if ("error" in open) return open;
    const title = normalizeThreadTitle(raw);
    if (!title) return { error: "title must be 1-80 characters on one line" };
    this.deps.agentStore.setThreadTitle(threadId, title);
    return this.publish(threadId)!;
  }

  setLongLived(threadId: string, raw: unknown): Result {
    const open = this.open(threadId);
    if ("error" in open) return open;
    if (typeof raw !== "boolean") return { error: "longLived must be a boolean" };
    this.deps.agentStore.setThreadLongLived(threadId, raw);
    return this.publish(threadId)!;
  }

  /** The manager's name for the thread: its first, or a new one when the
   *  thread moved on to another task. A title the user set stays, and a duty
   *  thread's title is not the manager's to change. */
  nameByAgent(threadId: string, raw: unknown):
    | { kind: "named"; title: string }
    | { kind: "renamed"; title: string; previous: string }
    | { kind: "same" | "user" | "duty"; title: string }
    | { error: string } {
    const open = this.open(threadId);
    if ("error" in open) return open;
    if (this.deps.dutySummary?.(threadId)) return { kind: "duty", title: open.title ?? "" };
    const title = normalizeThreadTitle(raw);
    if (!title) return { error: "title must be 1-80 characters on one line" };
    const outcome = this.deps.agentStore.nameThreadByAgent(threadId, title);
    if (!outcome) return { error: "thread not found" };
    if (outcome.kind === "user") return outcome;
    if (outcome.kind === "same") return { kind: "same", title };
    this.publish(threadId);
    return outcome.previous === null ? { kind: "named", title } : { kind: "renamed", title, previous: outcome.previous };
  }

  markSeen(threadId: string, seq: unknown): Result {
    const open = this.open(threadId);
    if ("error" in open) return open;
    if (typeof seq !== "number" || !Number.isFinite(seq)) return { error: "seq must be a number" };
    this.deps.agentStore.markThreadSeen(threadId, seq);
    return this.publish(threadId)!;
  }

  /** Emit the thread's current DTO. Returns it (null when not a manager thread). */
  publish(threadId: string): ManagerThreadDto | null {
    const dto = this.dto(threadId);
    if (dto) this.deps.sse?.emit(SSE_EVENTS.managerThreadUpdated, { thread: dto });
    return dto;
  }

  private open(threadId: string): ManagerThreadDto | { error: string } {
    const dto = this.dto(threadId);
    if (!dto || dto.archivedAt) return { error: "thread not found" };
    return dto;
  }
}

/** Re-publishes a manager thread's DTO when something on the bus changed it:
 *  a message landed, or a wake started or finished. Deferred to a microtask so
 *  every sink sees the causing event first — the bus fans out synchronously.
 *  Also publishes every thread the store opens, whichever path opened it (the
 *  thread API, a worker's owner, an adopted project's, a fallback): a connected
 *  client would otherwise link to a thread it does not have. And a thread a
 *  worker joins, with the one it left: the projects their work ran in moved. */
export function startManagerThreadBroadcast(input: {
  sse: AgentSseEmitter;
  service: ManagerThreadService;
  agentStore: AgentStore;
  workers?: Pick<WorkersStore, "onOwnerChange">;
}): () => void {
  const pending = new Set<string>();
  const later = (threadId: string) => {
    if (pending.has(threadId)) return;
    pending.add(threadId);
    queueMicrotask(() => {
      pending.delete(threadId);
      input.service.publish(threadId);
    });
  };
  const stopCreated = input.agentStore.onManagerThreadCreated((t) => { input.service.publish(t.id); });
  // A worker made with a thread of its own tells of that thread twice in one
  // tick: at once when the thread is opened (above: a client must have it
  // before the worker's row names it), and here, with the project the first
  // could not know yet.
  const stopMoves = input.workers?.onOwnerChange(({ from, to }) => {
    if (from) later(from);
    later(to);
  });
  const stopChanged = input.sse.addSink((e) => {
    if (
      e.event !== SSE_EVENTS.agentMessageAppended &&
      e.event !== SSE_EVENTS.agentWakeStarted &&
      e.event !== SSE_EVENTS.agentWakeFinished
    ) return;
    const threadId = (e.data as { threadId: string }).threadId;
    const scope = (e.data as { scope?: string }).scope;
    if (scope && scope !== "manager") return;
    if (!scope && input.agentStore.getThreadScope(threadId) !== "manager") return;
    later(threadId);
  });
  return () => { stopCreated(); stopChanged(); stopMoves?.(); };
}
