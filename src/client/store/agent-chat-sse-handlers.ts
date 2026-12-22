import { appendMessageToThread, applyQueuedSnapshot, isoAfter, monitorsRevisionBefore, nextContextUsageSeq, nextQueueSeq, scopeKey, withWakeReason } from "./agent-chat-utils";
import { findScopeKeyByThreadId, updateThreadByKey } from "./agent-chat-store-helpers";
import type {
  AgentChatGet,
  AgentChatSet,
  AgentContextUsage,
  AgentMessage,
  ThreadState
} from "./agent-chat-types";
import type { AgentMessagePatchDto, AgentMessageStreamDto, AgentMonitorsRevision, AgentPendingMonitorDto, AgentQueuedMessageDto } from "@shared/api-contracts";
import type { AgentScope, AgentWakeReason } from "@shared/api-contracts";
import type { DutyReportOutcome } from "@shared/api/schedules";

/** Report marks heard live that the store keeps apart from their messages. */
const DUTY_MARKS_KEPT = 200;

export function createSseHandlers(set: AgentChatSet, get: AgentChatGet) {
  return {
    onMessageAppended: (threadId: string, message: AgentMessage, fromHistory = false) => {
      const clearStream = !fromHistory && message.role === "assistant" && message.wakeId ? message.wakeId : null;
      set((state) => {
        const dropStream = clearStream !== null && state.messageStreams.get(threadId)?.wakeId === clearStream;
        const key = findScopeKeyByThreadId(state, threadId);
        let nextThreads: Map<string, ThreadState> | null = null;
        if (key) {
          const current = state.threadsByScope.get(key);
          if (current) {
            // A subagent's conversation is read whole, for its steps: none of it is
            // dropped, or the steps would be read again at every step it takes.
            // Or held whole by a second view (History): its rows stay under it.
            const trimMessages = !key.startsWith("subagent:") && !state.wholeHeld.has(key);
            const updated = appendMessageToThread(current, message, { trimMessages });
            if (updated !== current) {
              nextThreads = new Map(state.threadsByScope);
              nextThreads.set(key, updated);
            }
          }
        }
        if (!dropStream && !nextThreads) return state;
        const patch: Partial<ReturnType<AgentChatGet>> = {};
        if (dropStream) {
          const messageStreams = new Map(state.messageStreams);
          messageStreams.delete(threadId);
          patch.messageStreams = messageStreams;
        }
        if (nextThreads) patch.threadsByScope = nextThreads;
        return patch;
      });
    },

    onMessagesDeleted: (threadId: string, messageIds: readonly string[]) => {
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      const gone = new Set(messageIds);
      updateThreadByKey(set, key, (thread) => {
        // Kept by id too: a read on its way may still carry one.
        if (messageIds.every((id) => thread.deletedIds?.has(id))) return thread;
        const deletedIds = new Set([...thread.deletedIds ?? [], ...messageIds]);
        return thread.messages.some((m) => gone.has(m.id))
          ? { ...thread, deletedIds, messages: thread.messages.filter((m) => !gone.has(m.id)) }
          : { ...thread, deletedIds };
      });
    },

    onDutyReport: (threadId: string, messageId: string, outcome: DutyReportOutcome) => {
      set((state) => {
        const dutyMarks = new Map(state.dutyMarks).set(messageId, outcome);
        // The newest only: older marks are on their messages by then.
        for (const old of dutyMarks.keys()) {
          if (dutyMarks.size <= DUTY_MARKS_KEPT) break;
          dutyMarks.delete(old);
        }
        return { dutyMarks };
      });
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      updateThreadByKey(set, key, (thread) => thread.messages.some((m) => m.id === messageId)
        ? { ...thread, messages: thread.messages.map((m) => (m.id === messageId ? { ...m, dutyReport: outcome } : m)) }
        : thread);
    },

    onMessageStreams: (streams: AgentMessageStreamDto[]) => set((state) => {
      if (streams.length === 0 && state.messageStreams.size === 0) return state;
      return {
        messageStreams: new Map(streams.map(({ threadId, wakeId, totalText }) => [threadId, { wakeId, totalText }]))
      };
    }),

    onMessagePatch: ({ threadId, wakeId, offset, deltaText }: AgentMessagePatchDto): boolean => {
      const previous = get().messageStreams.get(threadId);
      // SSE is ordered. A missing baseline means reconnect for an authoritative
      // snapshot rather than silently showing an incomplete reply.
      if (!Number.isSafeInteger(offset) || offset < 0 || typeof deltaText !== "string") return false;
      if (offset !== 0 && (previous?.wakeId !== wakeId || offset > previous.totalText.length)) return false;
      const totalText = (offset ? previous!.totalText.slice(0, offset) : "") + deltaText;
      const hidden = previous?.wakeId === wakeId && previous.hidden === true;
      if (previous?.wakeId === wakeId && previous.totalText === totalText) return true;
      set((state) => {
        const messageStreams = new Map(state.messageStreams);
        messageStreams.set(threadId, hidden ? { wakeId, totalText, hidden: true } : { wakeId, totalText });
        return { messageStreams };
      });
      return true;
    },

    onWakeStarted: (
      threadId: string,
      wakeId: string,
      reason: AgentWakeReason,
      startedAt: string,
      scope?: AgentScope,
      scopeId?: string | null
    ) => {
      let key = findScopeKeyByThreadId(get(), threadId);
      // A worker's conversation that did not exist when its page read it, or
      // while that read is on its way (no thread then): its first wake names
      // it. Bind it and read it once, so what it says (its pending monitors
      // among it) reaches the page; a read on its way reads again for it.
      // Only an entry still without a thread is bound, so this cannot loop.
      if (!key && scope === "worker" && scopeId) {
        const workerKey = scopeKey({ type: "worker", workerId: scopeId });
        if (get().threadsByScope.get(workerKey)?.threadId === null) {
          updateThreadByKey(set, workerKey, (t) => ({ ...t, threadId }));
          key = workerKey;
          void get().ensureThreadLoaded({ type: "worker", workerId: scopeId }).catch(() => {});
        }
      }
      if (!key) return;
      updateThreadByKey(set, key, (t) => ({
        ...t,
        wakeReasonsById: withWakeReason(t.wakeReasonsById, wakeId, reason),
        wakePhase: { wakeId, phase: "thinking", startedAt },
        // A new wake can only acquire the thread lock after any prior manual/idle
        // compaction finished; a gate compaction starts after its own wake.
        compressionPhase:
          t.compressionPhase && isoAfter(startedAt, t.compressionPhase.startedAt)
            ? null
            : t.compressionPhase
      }));
    },

    onMonitorsChanged: (threadId: string, monitors: AgentPendingMonitorDto[], revision: AgentMonitorsRevision) => {
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      updateThreadByKey(set, key, (t) => (
        t.monitorsRevision !== null && monitorsRevisionBefore(revision, t.monitorsRevision) ? t : { ...t, monitors, monitorsRevision: revision }
      ));
    },

    onContextUsageUpdated: (threadId: string, _wakeId: string, contextUsage: AgentContextUsage) => {
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      const usageSeq = nextContextUsageSeq();
      updateThreadByKey(set, key, (t) => ({
        ...t,
        contextUsage,
        contextUsageSeq: usageSeq
      }));
    },

    onWakeFinished: (threadId: string, wakeId: string, contextUsage?: AgentContextUsage | null) => {
      const usageSeq = contextUsage != null ? nextContextUsageSeq() : null;
      set((state) => {
        const dropStream = state.messageStreams.get(threadId)?.wakeId === wakeId;
        const key = findScopeKeyByThreadId(state, threadId);
        let nextThreads: Map<string, ThreadState> | null = null;
        if (key) {
          const current = state.threadsByScope.get(key);
          if (current) {
            nextThreads = new Map(state.threadsByScope);
            nextThreads.set(key, {
              ...current,
              // Its start stays: it is how a page read taken before this wake began
              // is known to be older (see adoptActiveWake).
              wakePhase: { wakeId, phase: "idle", ...(current.wakePhase.wakeId === wakeId && current.wakePhase.startedAt ? { startedAt: current.wakePhase.startedAt } : {}) },
              compressionPhase: current.wakePhase.wakeId === wakeId ? null : current.compressionPhase,
              contextUsage: contextUsage ?? current.contextUsage,
              ...(usageSeq !== null ? { contextUsageSeq: usageSeq } : {})
            });
          }
        }
        if (!dropStream && !nextThreads) return state;
        const patch: Partial<ReturnType<AgentChatGet>> = {};
        if (dropStream) {
          const messageStreams = new Map(state.messageStreams);
          messageStreams.delete(threadId);
          patch.messageStreams = messageStreams;
        }
        if (nextThreads) patch.threadsByScope = nextThreads;
        return patch;
      });
    },

    onCompressionStarted: (threadId: string, compressionId: string, startedAt: string) => {
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      updateThreadByKey(set, key, (t) => ({
        ...t,
        compressionPhase: { compressionId, startedAt }
      }));
    },

    onCompressionFinished: (
      threadId: string,
      compressionId: string,
      contextUsage?: AgentContextUsage | null
    ) => {
      const usageSeq = contextUsage != null ? nextContextUsageSeq() : null;
      const clear = (t: ThreadState): ThreadState => ({
        ...t,
        compressionPhase:
          !t.compressionPhase || t.compressionPhase.compressionId === compressionId
            ? null
            : t.compressionPhase,
        contextUsage: contextUsage ?? t.contextUsage,
        ...(usageSeq !== null ? { contextUsageSeq: usageSeq } : {})
      });
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      updateThreadByKey(set, key, clear);
    },

    onCompressionFailed: (threadId: string, compressionId: string) => {
      get().onCompressionFinished(threadId, compressionId);
    },

    onQueuedMessagesChanged: (threadId: string, queuedMessages: AgentQueuedMessageDto[]) => {
      const key = findScopeKeyByThreadId(get(), threadId);
      if (!key) return;
      const snapshotSeq = nextQueueSeq();
      updateThreadByKey(set, key, (t) => ({
        ...t,
        ...applyQueuedSnapshot(t, t.messages, queuedMessages, snapshotSeq)
      }));
    }
  };
}
