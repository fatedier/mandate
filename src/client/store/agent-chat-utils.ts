import type { AgentMessage } from "./agent-chat";
import type { AgentContextUsage, ChatThreadScope, PendingMessage, ThreadState } from "./agent-chat-types";
import type { AgentActiveWakeDto, AgentMonitorsRevision, AgentPendingMonitorDto, AgentQueuedMessageDto, AgentWakeReason } from "@shared/api-contracts";

const MAX_MESSAGES_PER_THREAD = 500;

export function scopeKey(scope: ChatThreadScope): string {
  return scope.type === "worker" ? `worker:${scope.workerId}` : `${scope.type}:${scope.threadId}`;
}

export function scopeFromKey(key: string): ChatThreadScope | null {
  if (key.startsWith("manager:")) return { type: "manager", threadId: key.slice("manager:".length) };
  if (key.startsWith("personal:")) return { type: "personal", threadId: key.slice("personal:".length) };
  if (key.startsWith("side_chat:")) return { type: "side_chat", threadId: key.slice("side_chat:".length) };
  if (key.startsWith("subagent:")) return { type: "subagent", threadId: key.slice("subagent:".length) };
  if (key.startsWith("worker:")) {
    return { type: "worker", workerId: key.slice("worker:".length) };
  }
  return null;
}

export function newThreadState(): ThreadState {
  return {
    threadId: null,
    messages: [],
    oldestSeqLoaded: null,
    hasMoreOlder: false,
    wakeReasonsById: new Map(),
    wakePhase: { wakeId: null, phase: "idle" },
    compressionPhase: null,
    pendingUserMessages: new Map(),
    contextUsage: null,
    monitors: [],
    monitorsRevision: null,
    loaded: false
  };
}

export function mergeWakeReasons(
  current: Map<string, AgentWakeReason>,
  messages: AgentMessage[]
): Map<string, AgentWakeReason> {
  let next = current;
  for (const message of messages) {
    if (!message.wakeId || !message.wakeReason) continue;
    if (next.get(message.wakeId) === message.wakeReason) continue;
    if (next === current) next = new Map(current);
    next.set(message.wakeId, message.wakeReason);
  }
  return next;
}

export function withWakeReason(
  current: Map<string, AgentWakeReason>,
  wakeId: string,
  reason: AgentWakeReason
): Map<string, AgentWakeReason> {
  if (current.get(wakeId) === reason) return current;
  const next = new Map(current);
  next.set(wakeId, reason);
  return next;
}

export function genLocalId(): string {
  return `local-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`;
}

export function lastSeq(thread: ThreadState): number {
  return thread.messages.length > 0 ? thread.messages[thread.messages.length - 1]!.seq : 0;
}

/** Whether two server ISO timestamps parse cleanly and `later` is strictly after `earlier`. */
export function isoAfter(later: string, earlier: string): boolean {
  const laterMs = Date.parse(later);
  const earlierMs = Date.parse(earlier);
  return Number.isFinite(laterMs) && Number.isFinite(earlierMs) && laterMs > earlierMs;
}

export function compareTimelineMessages(a: AgentMessage, b: AgentMessage): number {
  return a.seq - b.seq || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** What a read brought, without the messages the conversation was told are
 *  deleted: the read may have set out before they went. */
export function withoutDeleted(thread: Pick<ThreadState, "deletedIds">, messages: AgentMessage[]): AgentMessage[] {
  const gone = thread.deletedIds;
  return gone && messages.some((m) => gone.has(m.id)) ? messages.filter((m) => !gone.has(m.id)) : messages;
}

export function mergeMessages(existing: AgentMessage[], incoming: AgentMessage[], { trim = true }: { trim?: boolean } = {}): AgentMessage[] {
  const byId = new Map<string, AgentMessage>();
  for (const message of existing) byId.set(message.id, message);
  for (const message of incoming) {
    // An older read of a reply does not take back the mark it has since.
    const held = byId.get(message.id)?.dutyReport;
    byId.set(message.id, held && !message.dutyReport ? { ...message, dutyReport: held } : message);
  }
  return trim ? trimToRecentWindow([...byId.values()]) : [...byId.values()].sort(compareTimelineMessages);
}

function trimToRecentWindow(messages: AgentMessage[]): AgentMessage[] {
  const sorted = [...messages].sort(compareTimelineMessages);
  return sorted.length > MAX_MESSAGES_PER_THREAD
    ? sorted.slice(sorted.length - MAX_MESSAGES_PER_THREAD)
    : sorted;
}

function oldestLoadedAfterAppend(
  thread: ThreadState,
  messages: AgentMessage[]
): {
  oldestSeqLoaded: number | null;
  hasMoreOlder: boolean;
} {
  const previousOldest = thread.oldestSeqLoaded ?? thread.messages[0]?.seq ?? null;
  const oldestSeqLoaded = messages[0]?.seq ?? null;
  const trimmedOlder =
    previousOldest !== null && oldestSeqLoaded !== null && oldestSeqLoaded > previousOldest;
  return {
    oldestSeqLoaded,
    hasMoreOlder: thread.hasMoreOlder || trimmedOlder
  };
}

export function reconcilePendingWithMessages(
  pending: Map<string, PendingMessage>,
  messages: AgentMessage[]
): Map<string, PendingMessage> {
  let next = pending;
  for (const message of messages) {
    if (message.role !== "user") continue;
    let foundLocalId: string | null = null;
    for (const [localId, item] of next) {
      if (pendingMatchesMessage(localId, item, message)) {
        foundLocalId = localId;
        break;
      }
    }
    if (foundLocalId !== null) {
      if (next === pending) next = new Map(pending);
      next.delete(foundLocalId);
    }
  }
  return next;
}

let localQueueSeq = 0;

/** Advances and returns the client-side queue sequence for both GET snapshots
 *  and local queue additions/cancellations so stale or out-of-order GET
 *  responses never clobber newer local queue state. */
export function nextQueueSeq(): number {
  return ++localQueueSeq;
}

let localContextUsageSeq = 0;

/** Advances and returns the client-side sequence for contextUsage reads and
 *  live SSE updates so an in-flight GET snapshot never clobbers newer SSE usage. */
export function nextContextUsageSeq(): number {
  return ++localContextUsageSeq;
}

/** Merges an HTTP snapshot's `contextUsage` into `current`, keeping any newer
 *  live SSE update that arrived after `readSeq` was captured. */
export function applyContextUsageRead(
  current: Pick<ThreadState, "contextUsage" | "contextUsageSeq">,
  incoming: AgentContextUsage | null,
  readSeq: number,
  { allowNull = false }: { allowNull?: boolean } = {}
): Pick<ThreadState, "contextUsage" | "contextUsageSeq"> {
  if ((current.contextUsageSeq ?? 0) > readSeq) {
    return { contextUsage: current.contextUsage, contextUsageSeq: current.contextUsageSeq };
  }
  if (!allowNull && incoming === null) {
    return { contextUsage: current.contextUsage, contextUsageSeq: current.contextUsageSeq };
  }
  return { contextUsage: incoming, contextUsageSeq: readSeq };
}

/** Merges authoritative server-queued user messages into `pendingUserMessages`,
 *  keeping local in-flight/failed entries intact, preserving newly queued items
 *  recorded after `snapshotSeq`, ignoring items cancelled after `snapshotSeq`,
 *  adding server-queued entries (such as Side Chat sends or items from another
 *  tab/reload), and pruning stale `queued` entries no longer on the server. */
export function reconcileServerQueued(
  pending: Map<string, PendingMessage>,
  messages: AgentMessage[],
  serverQueued: readonly AgentQueuedMessageDto[] | undefined,
  snapshotSeq?: number,
  cancelledQueuedIds?: ReadonlyMap<string, number>
): Map<string, PendingMessage> {
  const reconciled = reconcilePendingWithMessages(pending, messages);
  if (serverQueued === undefined) return reconciled;

  const landedRequestIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "user" && msg.content.type === "text" && msg.content.clientRequestId) {
      landedRequestIds.add(msg.content.clientRequestId);
    }
  }

  const next = new Map<string, PendingMessage>();
  const retainedNewerQueued: Array<[string, PendingMessage]> = [];
  for (const [localId, item] of reconciled) {
    if (item.status !== "queued") {
      next.set(localId, item);
    } else if (
      snapshotSeq !== undefined &&
      item.queuedEpoch !== undefined &&
      item.queuedEpoch > snapshotSeq
    ) {
      retainedNewerQueued.push([localId, item]);
    }
  }
  for (const item of serverQueued) {
    if (landedRequestIds.has(item.id)) continue;
    const cancelSeq = cancelledQueuedIds?.get(item.id);
    if (cancelSeq !== undefined && (snapshotSeq === undefined || cancelSeq > snapshotSeq)) continue;
    const existing = reconciled.get(item.id);
    next.set(item.id, {
      localId: item.id,
      content: existing?.content || item.content,
      ...(existing?.attachments ? { attachments: existing.attachments } : {}),
      ...(item.attachmentCount ? { attachmentCount: item.attachmentCount } : {}),
      status: "queued",
      createdAt: existing?.createdAt || item.createdAt,
      ...(existing?.answers ? { answers: existing.answers } : item.answers ? { answers: item.answers } : {}),
      ...(existing?.mentions ? { mentions: existing.mentions } : {}),
      ...(existing?.pageQuotes ? { pageQuotes: existing.pageQuotes } : item.pageQuotes ? { pageQuotes: item.pageQuotes } : {}),
      ...(item.sideChat || existing?.sideChat ? { sideChat: true } : {}),
      cancellable: item.cancellable,
      ...(existing?.queuedEpoch !== undefined ? { queuedEpoch: existing.queuedEpoch } : {})
    });
  }
  // Place locally queued items recorded after `snapshotSeq` AFTER older
  // server-queued items so FIFO delivery order is preserved.
  for (const [localId, item] of retainedNewerQueued) {
    if (!next.has(localId)) {
      next.set(localId, item);
    }
  }
  return next;
}

/** Drops cancellation tombstones already superseded by `snapshotSeq`. */
export function pruneCancelledQueued(
  cancelled: ReadonlyMap<string, number> | undefined,
  snapshotSeq: number | undefined
): ReadonlyMap<string, number> | undefined {
  if (!cancelled || cancelled.size === 0 || snapshotSeq === undefined) return cancelled;
  let changed = false;
  const next = new Map<string, number>();
  for (const [id, seq] of cancelled) {
    if (seq > snapshotSeq) next.set(id, seq);
    else changed = true;
  }
  if (!changed) return cancelled;
  return next.size > 0 ? next : undefined;
}

/** Applies a server `queuedMessages` snapshot to `thread`, rejecting snapshots
 *  older than one already applied so out-of-order GETs cannot revive items. */
export function applyQueuedSnapshot(
  thread: ThreadState,
  messages: AgentMessage[],
  serverQueued: readonly AgentQueuedMessageDto[] | undefined,
  snapshotSeq: number
): Pick<ThreadState, "pendingUserMessages" | "cancelledQueuedIds" | "queuedSnapshotSeq"> {
  if (serverQueued === undefined || (thread.queuedSnapshotSeq !== undefined && snapshotSeq < thread.queuedSnapshotSeq)) {
    return {
      pendingUserMessages: reconcilePendingWithMessages(thread.pendingUserMessages, messages),
      cancelledQueuedIds: thread.cancelledQueuedIds,
      queuedSnapshotSeq: thread.queuedSnapshotSeq
    };
  }
  return {
    pendingUserMessages: reconcileServerQueued(
      thread.pendingUserMessages,
      messages,
      serverQueued,
      snapshotSeq,
      thread.cancelledQueuedIds
    ),
    cancelledQueuedIds: pruneCancelledQueued(thread.cancelledQueuedIds, snapshotSeq),
    queuedSnapshotSeq: snapshotSeq
  };
}

export function appendMessageToThread(
  thread: ThreadState,
  message: AgentMessage,
  options: {
    trimMessages: boolean;
  }
): ThreadState {
  // Deleted since the read or the event that carries it set out.
  if (thread.deletedIds?.has(message.id)) return thread;
  const known = thread.messages.find((existing) => existing.id === message.id);
  if (known) {
    // Read again, it may carry what became of it since (a duty reply's report).
    if (!message.dutyReport || known.dutyReport === message.dutyReport) return thread;
    return { ...thread, messages: thread.messages.map((m) => (m === known ? { ...m, dutyReport: message.dutyReport } : m)) };
  }

  let pendingUserMessages = thread.pendingUserMessages;
  let wakePhase = thread.wakePhase;
  let compressionPhase = thread.compressionPhase;

  if (message.role === "user") {
    let foundLocalId: string | null = null;
    for (const [localId, pending] of pendingUserMessages) {
      if (pendingMatchesMessage(localId, pending, message)) {
        foundLocalId = localId;
        break;
      }
    }
    if (foundLocalId !== null) {
      pendingUserMessages = new Map(pendingUserMessages);
      pendingUserMessages.delete(foundLocalId);
    }
    if (
      message.source === "compression" &&
      compressionPhase &&
      isoAfter(message.createdAt, compressionPhase.startedAt)
    ) {
      compressionPhase = null;
    }
  }

  if (
    message.role === "assistant" &&
    message.wakeId &&
    wakePhase.wakeId === message.wakeId &&
    message.content.type === "assistant" &&
    (message.content.toolCalls?.length ?? 0) === 0 &&
    message.content.endTurn !== false
  ) {
    wakePhase = { ...wakePhase, phase: "idle" };
  }

  const messages = options.trimMessages
    ? trimToRecentWindow([...thread.messages, message])
    : [...thread.messages, message].sort(compareTimelineMessages);

  return {
    ...thread,
    messages,
    pendingUserMessages,
    wakeReasonsById: mergeWakeReasons(thread.wakeReasonsById, [message]),
    wakePhase,
    compressionPhase,
    ...oldestLoadedAfterAppend(thread, messages)
  };
}

/** Whether a stored message is the one a pending stand-in was sent as. */
export function pendingMatchesMessage(
  localId: string,
  pending: PendingMessage,
  message: AgentMessage
): boolean {
  if (pending.messageId === message.id) return true;
  return message.content.type === "text" && message.content.clientRequestId === localId;
}

/** What a read of a thread's page says its agent waits on, and the revision
 *  that is current as of. Null monitors: the read did not say. */
interface MonitorsRead {
  monitors: AgentPendingMonitorDto[] | null;
  monitorsRevision: AgentMonitorsRevision | null;
}

/** Whether a pending-monitor revision is older than another: an earlier boot,
 *  or fewer changes within the same one. */
export function monitorsRevisionBefore(a: AgentMonitorsRevision, b: AgentMonitorsRevision): boolean {
  return a.boot < b.boot || (a.boot === b.boot && a.seq < b.seq);
}

/** Take a read's pending monitors unless the store holds a later revision
 *  (agentMonitorsChanged sent after the read). Equal revisions are the same
 *  set. */
export function reconcileMonitorsRead(thread: ThreadState, read: MonitorsRead): ThreadState {
  if (!read.monitors) return thread;
  const held = thread.monitorsRevision;
  if (held !== null && (read.monitorsRevision === null || monitorsRevisionBefore(read.monitorsRevision, held))) return thread;
  return { ...thread, monitors: read.monitors, monitorsRevision: read.monitorsRevision };
}

/** What a read of a thread's page says of its wakes, on the server's clock. */
interface WakeRead {
  activeWake: AgentActiveWakeDto | null;
  /** Any compaction is in flight on the thread; absent from a read that does not say. */
  compacting?: boolean;
  readAt: string | null;
}

/** Bring the store's wake phase up to what a page read found. Wakes on a thread
 *  run one at a time and every start is on the server's clock, so starts order
 *  them: the read's running wake is taken unless the store holds one that began
 *  later (the read is older), and a read that found nothing running ends a wake
 *  that began before the read. What the store saw finish stays finished. */
export function reconcileWakeRead(thread: ThreadState, read: WakeRead): ThreadState {
  return endMissedCompaction(reconcileWakePhase(thread, read), read);
}

/** A compaction leaves the store by its finished or failed event, and one
 *  missed (the page asleep for the minute it takes, the stream down) would
 *  leave the thread compacting for good. A read taken after the compaction
 *  began that explicitly reports `compacting: false` ends it, even when a
 *  wake is running now (whether a new wake started right after manual
 *  compaction or the current wake moved past its gate compaction). */
function endMissedCompaction(thread: ThreadState, read: WakeRead): ThreadState {
  const phase = thread.compressionPhase;
  if (!phase || read.compacting !== false || !read.readAt || !isoAfter(read.readAt, phase.startedAt)) return thread;
  return { ...thread, compressionPhase: null };
}

function reconcileWakePhase(thread: ThreadState, read: WakeRead): ThreadState {
  const current = thread.wakePhase;
  const currentStart = current.startedAt ??
    thread.messages.find((message) => message.wakeId === current.wakeId && message.wakeStartedAt)?.wakeStartedAt;
  const active = read.activeWake;
  if (!active) {
    const endedBeforeRead = current.phase !== "idle" && currentStart && read.readAt && currentStart < read.readAt;
    return endedBeforeRead ? { ...thread, wakePhase: { ...current, phase: "idle" } } : thread;
  }
  if (current.wakeId === active.wakeId) {
    if (current.phase === "idle" || current.startedAt) return thread;
    return { ...thread, wakePhase: { ...current, startedAt: active.startedAt } };
  }
  if (currentStart && currentStart >= active.startedAt) return thread;
  return { ...thread, wakePhase: { wakeId: active.wakeId, phase: "thinking", startedAt: active.startedAt } };
}
