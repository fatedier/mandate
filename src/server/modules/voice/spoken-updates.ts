import type { AgentSseEmitter } from "../sse/sse-events.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import type { AgentStore } from "../agent/agent-store.js";
import type { ThreadStatusSnapshotDto, WaitingEntryDto } from "../../../shared/api/thread-status.js";
import { WAITING_WORD } from "../../../shared/status-words.js";
import { isAgentHeld, isAgentQuestion } from "../notifications/waiting-match.js";
import { voicePauseAskUserNotice, voicePauseToolReviewNotice } from "./voice-texts.js";

const MAX = 300;
const clip = (text: string) => (text.length > MAX ? `${text.slice(0, MAX - 1)}…` : text);

/** A turn nobody asked for in that moment: a notice, a look the agent set,
 *  a subagent's result or a background command's end. */
const UNASKED_REASONS: ReadonlySet<string> = new Set(["thread-notice", "alarm", "subagent-result", "command-result", "schedule", "calendar"]);

/** The last thing the personal agent said in each turn a notice or an alarm
 *  started (or a wake explicitly tracked as a voice call handoff): one turn's,
 *  or that of every such turn that ended since a moment, oldest first. */
export function saidAfterNotices(
  agentStore: Pick<AgentStore, "getWakeById" | "latestAssistantTextOfWake" | "wakeIdsFinishedSince">,
  threadId: string,
  query: { wakeId: string; forceInclude?: boolean } | { since: string }
): Array<{ key: string; text: string }> {
  const wakeIds = "wakeId" in query
    ? (query.forceInclude || UNASKED_REASONS.has(agentStore.getWakeById(query.wakeId)?.reason ?? "") ? [query.wakeId] : [])
    : agentStore.wakeIdsFinishedSince(threadId, query.since, [...UNASKED_REASONS]);
  return wakeIds.flatMap((wakeId) => {
    const text = agentStore.latestAssistantTextOfWake(threadId, wakeId);
    return text ? [{ key: `said:${wakeId}`, text }] : [];
  });
}

/** A row Home lists, as it is said: "<title>: <word>.", or a pause notice for
 *  Personal agent's own mid-call ask_user / tool-call review hold when enabled. */
function waitingUpdateText(entry: WaitingEntryDto, announceAgentPauses: boolean): string | null {
  if (entry.kind === "agent") {
    if (!announceAgentPauses) return null;
    if (isAgentHeld(entry)) {
      return voicePauseToolReviewNotice();
    }
    if (isAgentQuestion(entry) && entry.text.trim()) {
      return voicePauseAskUserNotice(entry.text);
    }
    return null;
  }
  return `${entry.threadTitle ?? entry.workerName ?? ""}: ${WAITING_WORD[entry.waiting].toLowerCase()}.`;
}

/** Where a session's updates start: what the agent said since voice was
 *  turned on that the user has not heard yet (its earlier sessions heard `heard`). */
export interface SpokenUpdatesFrom {
  since: string;
  heard: ReadonlySet<string>;
}

/** Feeds a voice session what to say unasked: what the agent said at the
 *  end of a turn a notice, alarm, or tracked voice handoff started, and each
 *  row that comes onto Home's list (including Personal agent mid-call
 *  ask_user / toolReview pauses). Lives only while a session does. */
export function startSpokenUpdateSource(deps: {
  sse: AgentSseEmitter;
  /** What Home lists now: rows already there when a session opens are not
   *  news. */
  waiting: () => readonly WaitingEntryDto[];
  /** The personal agent's conversation. */
  personalThreadId: () => string;
  /** What the agent said at the end of turns a notice or an alarm started:
   *  one turn's, or every such turn's since a moment, oldest first. */
  saidAfter?: (query: { wakeId: string; forceInclude?: boolean } | { since: string }) => Array<{ key: string; text: string }>;
  /** Optional predicate identifying wakes started by voice handoffs during the active call. */
  isTrackedHandoffWake?: (wakeId: string) => boolean;
  /** Announce Personal agent's mid-call ask_user / tool-call review pauses. */
  announceAgentPauses?: boolean;
  /** Optional dynamic gate so Personal agent pauses are only announced for a tracked handoff turn. */
  shouldAnnounceAgentPauses?: () => boolean;
  /** Optional source of Personal agent's currently open ask_user questions by ID,
   *  so a newly added question still announces even when an older one is open. */
  openAgentQuestions?: () => ReadonlyArray<{ id: string; question: string }>;
}): (cb: (text: string, key?: string) => void, from?: SpokenUpdatesFrom) => () => void {
  const announceAgentPauses = deps.announceAgentPauses ?? false;
  return (cb, from) => {
    // A row leaves the list and comes back: said again.
    let listed = new Map<string, string>(deps.waiting().map((entry) => [entry.key, entry.text]));
    let knownQuestionIds = new Set<string>((deps.openAgentQuestions?.() ?? []).map((q) => q.id));
    // Each is said once, and not at all once heard.
    const told = new Set<string>(from?.heard);
    const tell = (said: { key: string; text: string }) => {
      if (told.has(said.key)) return;
      told.add(said.key);
      cb(clip(said.text), said.key);
    };
    const stopSse = deps.sse.addSink((e) => {
      if (e.event === SSE_EVENTS.agentWakeFinished) {
        const { threadId, wakeId } = e.data as { threadId: string; wakeId: string };
        if (threadId === deps.personalThreadId()) {
          const forceInclude = deps.isTrackedHandoffWake?.(wakeId) ?? false;
          for (const said of deps.saidAfter?.({ wakeId, forceInclude }) ?? []) tell(said);
        }
      } else if (e.event === SSE_EVENTS.threadStatus) {
        const { waiting } = e.data as ThreadStatusSnapshotDto;
        const allowAgentPause = announceAgentPauses && (deps.shouldAnnounceAgentPauses ? deps.shouldAnnounceAgentPauses() : true);
        if (deps.openAgentQuestions) {
          const currentQuestions = deps.openAgentQuestions();
          if (allowAgentPause) {
            for (const q of currentQuestions) {
              if (!knownQuestionIds.has(q.id) && q.question.trim()) {
                tell({ key: `question:${q.id}`, text: voicePauseAskUserNotice(q.question) });
              }
            }
          }
          knownQuestionIds = new Set(currentQuestions.map((q) => q.id));
        }
        for (const entry of waiting) {
          if (deps.openAgentQuestions && isAgentQuestion(entry)) continue;
          const prevText = listed.get(entry.key);
          const isNewOrUpdatedQuestion = prevText === undefined || (isAgentQuestion(entry) && prevText !== entry.text);
          if (isNewOrUpdatedQuestion) {
            const spoken = waitingUpdateText(entry, allowAgentPause);
            if (spoken) cb(clip(spoken));
          }
        }
        listed = new Map(waiting.map((entry) => [entry.key, entry.text]));
      }
    });
    // What was said while no session listened: as it opened, or while the
    // page was away.
    if (from && deps.saidAfter) for (const said of deps.saidAfter({ since: from.since })) tell(said);
    return stopSse;
  };
}
