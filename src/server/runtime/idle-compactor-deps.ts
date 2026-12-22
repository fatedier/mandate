import type { Config } from "../config.js";
import type { AgentStore } from "../modules/agent/agent-store.js";
import type { AgentAlarmManager } from "../modules/agent/agent-alarm-manager.js";
import type { WorkersStore } from "../modules/workers/workers-store.js";
import { isCompactableThread } from "../modules/agent/idle-compaction/cache-lifetime.js";
import type { IdleClockStore } from "../modules/agent/idle-compaction/idle-clock-store.js";
import type { IdleCompactor, IdleCompactorDeps } from "../modules/agent/idle-compaction/idle-compactor.js";
import type { AgentSseEmitter } from "../modules/sse/sse-events.js";
import { SSE_EVENTS } from "../../shared/api/sse.js";

const DEFAULT_IDLE_COMPACTION_LEAD_MINUTES = 5;

/**
 * What the runtime hands the idle clock: the
 * config's switch and minimum tokens as they are now, whether the thread may be
 * compacted, and whether one of its pending alarms is due first. The step
 * prompt and the compaction itself come from the wake scheduler and the
 * compression controller, passed through.
 */
export function idleCompactorDeps(input: {
  /** The live config: the runtime replaces it on a save. */
  config: () => Config;
  agentStore: Pick<AgentStore, "getThreadById">;
  workersStore: Pick<WorkersStore, "getById">;
  alarms: Pick<AgentAlarmManager, "list">;
  stepPromptFor: IdleCompactorDeps["stepPromptFor"];
  compact: IdleCompactorDeps["compact"];
  store?: IdleClockStore;
  isThreadBusy?: IdleCompactorDeps["isThreadBusy"];
}): IdleCompactorDeps {
  return {
    settings: () => {
      const agent = input.config().agent;
      return { enabled: agent.idleCompactionEnabled === true, leadMinutes: DEFAULT_IDLE_COMPACTION_LEAD_MINUTES, minTokens: agent.idleCompactionMinTokens };
    },
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    },
    typedLifetime: () => undefined,
    stepPromptFor: input.stepPromptFor,
    threadCompactable: (threadId) => {
      const thread = input.agentStore.getThreadById(threadId);
      const worker = thread?.scope === "worker" && thread.scopeId ? input.workersStore.getById(thread.scopeId) : null;
      return isCompactableThread(thread, Boolean(worker?.archivedAt));
    },
    // Pending alarms only (list's default).
    alarmDueBy: (threadId, atMs) => input.alarms.list(threadId).some((alarm) => Date.parse(alarm.fireAt) <= atMs),
    compact: input.compact,
    ...(input.store ? { store: input.store } : {}),
    ...(input.isThreadBusy ? { isThreadBusy: input.isThreadBusy } : {})
  };
}

/**
 * A voice line is written to its thread with no model call, so the idle
 * clock would not see someone talking: each one drops the thread's clock as
 * a call does (the next call that keeps the cache arms it again). Without
 * it a compaction could start mid-conversation and hide the lines spoken
 * while it ran, which its summary never read. Returns the unsubscribe.
 */
export function dropIdleClockOnVoice(sse: Pick<AgentSseEmitter, "addSink">, idle: Pick<IdleCompactor, "noteCallStarted">): () => void {
  return sse.addSink((e) => {
    if (e.event !== SSE_EVENTS.agentMessageAppended) return;
    const { threadId, message } = e.data as { threadId: string; message: { source?: string } };
    if (message?.source === "voice") idle.noteCallStarted(threadId);
  });
}
