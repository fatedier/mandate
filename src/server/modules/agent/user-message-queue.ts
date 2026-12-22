import { randomUUID } from "node:crypto";
import { logError } from "../../platform/logger.js";
import type {
  AgentStore, AgentThread, AgentWakeReason, AgentMessage, AgentMessageAttachment
} from "./agent-store.js";
import type { QueuedUserMessageStore } from "./queued-user-message-store.js";
import type { AgentMessageSource, RelayMarker, SideChatPart, VoiceHandoffPart } from "../../../shared/agent-message-types.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import { SSE_EVENTS, type AgentQueuedMessageDto } from "../../../shared/api-contracts.js";
import {
  answersMetadata, controlMetadata, landedAfterWaiting, openWhenWrittenMetadata, skippedContent,
  type AnsweredQuestion, type OpenQuestion, type QuestionSettlement, type QueuedAnswer
} from "../../../shared/questions.js";
import { mentionsMetadata, type Mention } from "../../../shared/mentions.js";
import { pageQuotesMetadata, type PageQuote } from "../../../shared/page-quotes.js";

export interface QueuedUserMessage {
  /** Persisted row id in `agent_queued_user_messages` when backed by a store. */
  rowId?: number;
  content: string;
  attachments: AgentMessageAttachment[];
  source: AgentMessageSource;
  sourceThreadId: string | null;
  clientRequestId?: string | null;
  relay?: RelayMarker | null;
  /** The questions this message was picked for; none when it was typed. */
  answers: AnsweredQuestion[];
  /** A control sent it for the user (Continue): not their answer to anything. */
  control: "continue" | null;
  /** Once it waits behind a running turn: the questions open when it was
   *  taken in, the ones it can answer when it lands. */
  openWhenWritten?: string[];
  /** What its `@<label>` words name, checked by the route. */
  mentions: Mention[];
  /** The items of the personal agent's page it quotes, checked by the route. */
  pageQuotes: PageQuote[];
  /** Once it waits behind a running turn: when it was taken in, the time
   *  the model reads on it when it lands. */
  arrivedAt?: string;
  /** A side chat handed over: the parts the chat draws. */
  sideChat?: SideChatPart;
  /** A request handed off from an active voice call. */
  voiceHandoff?: VoiceHandoffPart;
}

interface UserMessageQueueDeps {
  agentStore: AgentStore;
  /** Optional SQLite store for surviving unexpected restarts. */
  store?: QueuedUserMessageStore;
  sse?: Pick<AgentSseEmitter, "emit">;
  wakeScheduler: {
    wake: (threadId: string, reason: AgentWakeReason, triggerMessageId: string | null) => string | null;
    isThreadBusy?: (threadId: string) => boolean;
    getRunningWakeForThread?: (threadId: string) => unknown;
    /** A message sent to an idle thread is written, and its wake refused (a
     *  write the database refused): the thread's follow-up, whose flush wakes
     *  on it, is tried again. Without it the sender hears the refusal. */
    retryFollowUp?: (threadId: string, who: string, err: unknown) => void;
  };
  /** Every message the queue appends, as it lands (now or flushed later). */
  onMessageAppended?: (threadId: string, message: AgentMessage) => void;
  /** More of a message's metadata, worked out as it lands (now or flushed
   *  later): what stands then, not when it was taken in. It runs in the
   *  message's own write, so what else it writes goes in with the message
   *  or, refused, takes the message with it. */
  /** Returns extra metadata to record on a message as it lands in SQLite
   *  (and may perform landing side effects such as clearing worker plan
   *  questions). When `previewed` is provided (`!== undefined`), this commit
   *  is landing an already-steered message and must honor only the metadata
   *  previously previewed to the model. */
  metadataOnLanding?: (
    threadId: string,
    message: { source: AgentMessageSource; control: "continue" | null },
    previewed?: Record<string, unknown> | null
  ) => Record<string, unknown> | null;
  /** Side-effect-free counterpart to `metadataOnLanding` used when building
   *  mid-turn steer previews before the message lands in SQLite. */
  previewMetadataOnLanding?: (threadId: string, message: { source: AgentMessageSource; control: "continue" | null }) => Record<string, unknown> | null;
  /** What a conversation holds behind its running turn changed: a message
   *  was taken in, taken back, or dropped. One that lands is an appended
   *  message, said by its own event. */
  onQueueChanged?: (threadId: string) => void;
  /** The user's own words were taken in (not what their agent relayed, not
   *  a control sent for them), before anything hears the queue changed:
   *  waiting behind a running turn, they already answer. */
  onUserWords?: (threadId: string) => void;
  /** The user settled a question themselves, at the moment it was taken in:
   *  answered it (their own answer, not one their agent passed on), or
   *  skipped it. */
  onQuestionSettled?: (threadId: string, question: AnsweredQuestion, settled: QuestionSettlement) => void;
}

/** A message to a worker, addressed by its worker. A manager thread is
 *  addressed by id (submitThreadUserMessage). */
interface SubmitUserMessageInput {
  scope: "worker";
  scopeId: string;
  content: string;
  attachments?: AgentMessageAttachment[];
  clientRequestId?: string | null;
  relay?: RelayMarker | null;
  /** The Continue control sent it: it answers nothing. */
  control?: "continue" | null;
  /** What its `@<label>` words name (the caller checked them). */
  mentions?: Mention[];
}

interface SubmitThreadUserMessageInput {
  threadId: string;
  content: string;
  source: AgentMessageSource;
  sourceThreadId?: string | null;
  attachments?: AgentMessageAttachment[];
  clientRequestId?: string | null;
  relay?: RelayMarker | null;
  /** The open questions this message answers by a pick (the caller checked
   *  they are open). Absent or empty: the message was typed. */
  answers?: AnsweredQuestion[];
  /** The Continue control sent it: it answers no question. */
  control?: "continue" | null;
  /** What its `@<label>` words name (the caller checked them). */
  mentions?: Mention[];
  /** The page's items it quotes (the caller checked them). */
  pageQuotes?: PageQuote[];
  /** A side chat sent to this conversation: the parts the chat draws. */
  sideChat?: SideChatPart;
  /** A request handed off from an active voice call. */
  voiceHandoff?: VoiceHandoffPart;
  /** Optional arrival timestamp to preserve when queued behind a running turn. */
  arrivedAt?: string;
}

export interface SubmitUserMessageResult {
  threadId: string;
  messageId: string | null;
  wakeId: string | null;
  queued: boolean;
}

let nextSteerPreviewId = 0;

export class AgentUserMessageQueue {
  private readonly pendingByThread = new Map<string, QueuedUserMessage[]>();
  /** Queued messages currently locked by an in-flight mid-turn steer RPC so
   *  concurrent cancellation cannot drop a message the backend is accepting. */
  private readonly steeringItems = new WeakSet<QueuedUserMessage>();
  /** Stable, process-wide unique synthetic message IDs per queued item so
   *  `ModelImageFitter` never collides across steered image uploads. */
  private readonly steerPreviewIds = new WeakMap<QueuedUserMessage, string>();
  /** Side-effect-free landing metadata captured when each item was previewed
   *  for mid-turn steering so commit clears only what the model was told. */
  private readonly steerLandingMeta = new WeakMap<QueuedUserMessage, Record<string, unknown> | null>();
  /** Per thread, the last message a flush wrote whose wake was refused, and
   *  the thread's newest wake when it was written: a wake since read it. */
  private readonly unwokenByThread = new Map<string, { messageId: string; latestWakeId: string | null }>();

  constructor(private readonly deps: UserMessageQueueDeps) {
    if (deps.store) {
      for (const entry of deps.store.loadAll()) {
        ensureQueuedCorrelationId(entry.message);
        const pending = this.pendingByThread.get(entry.threadId) ?? [];
        pending.push(entry.message);
        this.pendingByThread.set(entry.threadId, pending);
      }
      for (const unwoken of deps.store.loadUnwoken()) {
        this.unwokenByThread.set(unwoken.threadId, {
          messageId: unwoken.messageId,
          latestWakeId: unwoken.latestWakeId
        });
      }
    }
  }

  submitUserMessage(input: SubmitUserMessageInput): SubmitUserMessageResult {
    const thread = this.deps.agentStore.getOrCreateThread(input.scope, input.scopeId);
    return this.submitThreadUserMessage({
      threadId: thread.id,
      content: input.content,
      source: "user",
      sourceThreadId: null,
      attachments: input.attachments,
      clientRequestId: input.clientRequestId,
      relay: input.relay,
      control: input.control,
      mentions: input.mentions
    });
  }

  submitThreadUserMessage(input: SubmitThreadUserMessageInput): SubmitUserMessageResult {
    const queued: QueuedUserMessage = {
      content: input.content,
      attachments: input.attachments ?? [],
      source: input.source,
      sourceThreadId: input.sourceThreadId ?? null,
      clientRequestId: normalizeClientRequestId(input.clientRequestId),
      relay: input.relay ?? null,
      answers: input.control || input.voiceHandoff ? [] : input.answers ?? [],
      control: input.control ?? null,
      mentions: input.mentions ?? [],
      pageQuotes: input.pageQuotes ?? [],
      ...(input.sideChat ? { sideChat: input.sideChat } : {}),
      ...(input.voiceHandoff ? { voiceHandoff: input.voiceHandoff } : {})
    };

    // Quotes alone are the user's words too: what they point at.
    const own = !queued.relay && !queued.control && !queued.voiceHandoff && (queued.source === "user" || queued.source === "voice") && (queued.content.trim() !== "" || queued.pageQuotes.length > 0);
    if (this.isBusy(input.threadId)) {
      if (own) {
        // Ending a run of holds is the review's; the reply is taken in whatever it meets.
        try { this.deps.onUserWords?.(input.threadId); } catch (err) { logError(`user words in ${input.threadId}`, err); }
      }
      this.enqueue(input.threadId, queued, input.arrivedAt);
      this.noteSettled(input.threadId, queued);
      return { threadId: input.threadId, messageId: null, wakeId: null, queued: true };
    }

    // Messages a refused flush kept go first, so this one lands after them;
    // refused again, this one is not written and the caller hears why. Each
    // counts as unwoken once written, as a flush's do.
    const latestWakeId = this.deps.agentStore.getLatestWakeForThread(input.threadId)?.id ?? null;
    const unwoken = (written: AgentMessage) => this.unwokenByThread.set(input.threadId, { messageId: written.id, latestWakeId });
    let message: AgentMessage;
    try {
      this.drainQueuedIntoThread(input.threadId, unwoken, latestWakeId);
      message = this.appendAndBroadcast(input.threadId, queued, unwoken, latestWakeId);
    } catch (err) {
      // What it did write is woken on when the thread's follow-up is tried again.
      if (this.unwokenByThread.has(input.threadId)) this.deps.wakeScheduler.retryFollowUp?.(input.threadId, `user message to ${input.threadId}`, err);
      throw err;
    }
    let wakeId: string | null;
    try {
      wakeId = this.deps.wakeScheduler.wake(input.threadId, "user", message.id);
      this.clearUnwokenState(input.threadId);
    } catch (err) {
      // Written, its wake refused (another writer held the database): the
      // thread's follow-up, which wakes on it, is tried again, and the
      // sender hears it was sent, not to send it again.
      if (!this.deps.wakeScheduler.retryFollowUp) throw err;
      this.deps.wakeScheduler.retryFollowUp(input.threadId, `user message ${message.id}`, err);
      wakeId = null;
    }
    // Others hear after: telling them cannot hold back this conversation's turn.
    this.noteSettled(input.threadId, queued);
    return { threadId: input.threadId, messageId: message.id, wakeId, queued: false };
  }

  /** Keeps the queued messages `keep` says to keep, telling the queue changed
   *  when one went; true when one did. */
  private take(threadId: string, keep: (message: QueuedUserMessage) => boolean): boolean {
    const pending = this.pendingByThread.get(threadId);
    if (!pending || pending.length === 0) return false;
    const removed: QueuedUserMessage[] = [];
    const next: QueuedUserMessage[] = [];
    for (const message of pending) {
      if (keep(message)) next.push(message);
      else removed.push(message);
    }
    if (removed.length === 0) return false;
    if (this.deps.store) {
      const ids = removed.flatMap((message) => (message.rowId !== undefined ? [message.rowId] : []));
      if (ids.length > 0) this.deps.store.removeByIds(ids);
    }
    if (next.length === 0) this.pendingByThread.delete(threadId);
    else this.pendingByThread.set(threadId, next);
    this.deps.onQueueChanged?.(threadId);
    this.emitQueueChanged(threadId);
    return true;
  }

  /** The questions the user's own answer names are settled; their agent's,
   *  passed on for them, it already knows of. */
  private noteSettled(threadId: string, queued: QueuedUserMessage): void {
    if (queued.relay || queued.voiceHandoff) return;
    for (const question of queued.answers) this.deps.onQuestionSettled?.(threadId, question, { how: "answered", answer: queued.content });
  }

  /** The user skipped an open question (the caller checked it is): it
   *  closes now, and its asker reads that it was skipped when it next looks.
   *  Nobody is woken. With the asker idle the row lands now; mid-turn it
   *  waits in the mailbox for the turn's next step, never between a tool
   *  call and its result, and the question counts as closed meanwhile. */
  skipQuestion(threadId: string, question: Pick<OpenQuestion, "id" | "question">): void {
    const content = skippedContent(question);
    if (this.isBusy(threadId)) {
      this.deps.agentStore.enqueueMailboxMessage({ threadId, role: "user", source: "question-skip", content, triggerTurn: false });
      this.deps.onQueueChanged?.(threadId);
    } else {
      const message = this.deps.agentStore.appendMessage({ threadId, role: "user", source: "question-skip", content });
      this.deps.sse?.emit(SSE_EVENTS.agentMessageAppended, { threadId, message });
      this.deps.onMessageAppended?.(threadId, message);
    }
    this.deps.onQuestionSettled?.(threadId, { id: question.id, question: question.question }, { how: "skipped" });
  }

  /** Writes what waited and wakes on the last of it. Messages written whose
   *  wake was refused (another writer held the database) are woken on at
   *  the next flush, unless a wake started since, which read them. */
  flushIfIdle(threadId: string): string | null {
    if (this.isBusy(threadId)) return null;
    const unwoken = this.unwokenByThread.get(threadId);
    if (!unwoken && this.pendingCount(threadId) === 0) return null;
    const latestWakeId = this.deps.agentStore.getLatestWakeForThread(threadId)?.id ?? null;
    if (unwoken && unwoken.latestWakeId !== latestWakeId) {
      this.clearUnwokenState(threadId);
    }
    // Each one counts as unwoken the moment it is written: a write after it
    // can be refused too.
    this.drainQueuedIntoThread(threadId, (message) => this.unwokenByThread.set(threadId, { messageId: message.id, latestWakeId }), latestWakeId);
    const trigger = this.unwokenByThread.get(threadId);
    if (!trigger) return null;
    const wakeId = this.deps.wakeScheduler.wake(threadId, "user", trigger.messageId);
    this.clearUnwokenState(threadId);
    return wakeId;
  }

  flushQueuedIntoThread(threadId: string): AgentMessage[] {
    return this.drainQueuedIntoThread(threadId);
  }

  /** Previews the queued messages for `threadId` as synthetic AgentMessages
   *  without writing to SQLite or mutating any landing metadata, and locks
   *  them against concurrent `removeQueuedMessage` until `commitSteeredQueued`
   *  or `releaseSteeredQueued`. */
  claimQueuedForSteer(threadId: string): { items: QueuedUserMessage[]; previews: AgentMessage[] } | null {
    const pending = this.pendingByThread.get(threadId);
    if (!pending || pending.length === 0) return null;
    const items = pending.filter((message) => !this.steeringItems.has(message));
    if (items.length === 0) return null;
    const now = new Date().toISOString();
    let appliedPreviewLandingMeta = false;
    const previews: AgentMessage[] = items.map((queued, index) => {
      this.steeringItems.add(queued);
      let previewId = this.steerPreviewIds.get(queued);
      if (!previewId) {
        previewId = `steer_preview_${++nextSteerPreviewId}`;
        this.steerPreviewIds.set(queued, previewId);
      }
      let landingMeta: Record<string, unknown> | null = null;
      if (!appliedPreviewLandingMeta && this.deps.previewMetadataOnLanding) {
        landingMeta = this.deps.previewMetadataOnLanding(threadId, {
          source: queued.source,
          control: queued.control
        });
        if (landingMeta && Object.keys(landingMeta).length > 0) {
          appliedPreviewLandingMeta = true;
        }
      }
      this.steerLandingMeta.set(queued, landingMeta);
      return {
        id: previewId,
        threadId,
        seq: index + 1,
        role: "user",
        source: queued.source,
        sourceThreadId: queued.sourceThreadId,
        wakeId: null,
        content: this.buildPreviewContent(threadId, queued, landingMeta),
        createdAt: queued.arrivedAt ?? now
      };
    });
    this.emitQueueChanged(threadId);
    return { items, previews };
  }

  /** Releases in-flight steer locks when a steer attempt is skipped or rejected,
   *  leaving the messages queued for normal end-of-turn flush or cancellation. */
  releaseSteeredQueued(items: readonly QueuedUserMessage[]): void {
    if (items.length === 0) return;
    const itemSet = new Set(items);
    const affectedThreads: string[] = [];
    for (const [threadId, pending] of this.pendingByThread) {
      if (pending.some((queued) => itemSet.has(queued))) {
        affectedThreads.push(threadId);
      }
    }
    for (const item of items) {
      this.steeringItems.delete(item);
      this.steerLandingMeta.delete(item);
    }
    for (const threadId of affectedThreads) {
      this.emitQueueChanged(threadId);
    }
  }

  /** Persists and dequeues the exact items accepted by a mid-turn steer RPC,
   *  broadcasting `agentMessageAppended` so the UI promotes them into the live
   *  transcript in chronological order. Any items that fail to persist (e.g.
   *  due to transient SQLite contention) are returned in `remaining` and kept
   *  locked in `steeringItems` until the caller retries or releases them. */
  commitSteeredQueued(
    threadId: string,
    items: readonly QueuedUserMessage[]
  ): { written: AgentMessage[]; remaining: QueuedUserMessage[] } {
    const pending = this.pendingByThread.get(threadId);
    const written: AgentMessage[] = [];
    const remaining: QueuedUserMessage[] = [];
    if (!pending || pending.length === 0) {
      for (const item of items) {
        this.steeringItems.delete(item);
        this.steerLandingMeta.delete(item);
      }
      return { written, remaining };
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (pending.indexOf(item) === -1) {
        this.steeringItems.delete(item);
        this.steerLandingMeta.delete(item);
        continue;
      }
      try {
        const previewed = this.steerLandingMeta.has(item) ? (this.steerLandingMeta.get(item) ?? null) : undefined;
        written.push(this.appendAndBroadcast(threadId, item, () => {
          const curIdx = pending.indexOf(item);
          if (curIdx !== -1) pending.splice(curIdx, 1);
        }, undefined, previewed));
        this.steeringItems.delete(item);
        this.steerLandingMeta.delete(item);
      } catch {
        for (let j = i; j < items.length; j++) {
          const rest = items[j]!;
          if (pending.indexOf(rest) !== -1) {
            remaining.push(rest);
          } else {
            this.steeringItems.delete(rest);
            this.steerLandingMeta.delete(rest);
          }
        }
        break;
      }
    }
    if (pending.length === 0) this.pendingByThread.delete(threadId);
    return { written, remaining };
  }

  /** Writes the queued messages in order, each leaving the queue the moment
   *  it is written (before what follows a write, which can fail too): one the
   *  database refuses stays queued with the ones after it, for the next
   *  flush, and none is written twice. */
  private drainQueuedIntoThread(threadId: string, onWritten?: (message: AgentMessage) => void, persistUnwokenLatestWakeId?: string | null): AgentMessage[] {
    const queued = this.pendingByThread.get(threadId);
    if (!queued || queued.length === 0) return [];
    const written: AgentMessage[] = [];
    while (queued.length > 0) {
      written.push(this.appendAndBroadcast(threadId, queued[0]!, (message) => {
        queued.shift();
        onWritten?.(message);
      }, persistUnwokenLatestWakeId));
    }
    if (queued.length === 0) this.pendingByThread.delete(threadId);
    return written;
  }

  pendingCount(threadId: string): number {
    return this.pendingByThread.get(threadId)?.length ?? 0;
  }

  /** User-facing queued messages currently waiting behind a running turn on
   *  `threadId`, in FIFO arrival order (for hydrating the Queued strip on
   *  initial load, navigation from Side Chat, or page reload). */
  listQueued(threadId: string): AgentQueuedMessageDto[] {
    const pending = this.pendingByThread.get(threadId);
    if (!pending || pending.length === 0) return [];
    const result: AgentQueuedMessageDto[] = [];
    for (const item of pending) {
      if (!isUserVisibleQueued(item)) continue;
      ensureQueuedCorrelationId(item);
      const isSideChat = Boolean(item.sideChat);
      const displayContent = item.sideChat
        ? (item.sideChat.note.trim() || item.sideChat.summary)
        : item.content;
      result.push({
        id: item.clientRequestId!,
        content: displayContent,
        createdAt: item.arrivedAt ?? new Date().toISOString(),
        ...(item.attachments.length > 0 ? { attachmentCount: item.attachments.length } : {}),
        ...(item.answers.length > 0 ? { answers: item.answers } : {}),
        ...(item.pageQuotes.length > 0 ? { pageQuotes: item.pageQuotes } : {}),
        ...(isSideChat ? { sideChat: true as const } : {}),
        cancellable: Boolean(item.clientRequestId && !isSideChat && !this.steeringItems.has(item))
      });
    }
    return result;
  }

  /** What the user said to a conversation whose turn is running, not yet a
   *  row there: each such message answers the questions it names. Only their
   *  own words (typed, spoken, or sent by their agent for them): nothing else
   *  answers a question. */
  queuedAnswers(threadId: string): QueuedAnswer[] {
    return (this.pendingByThread.get(threadId) ?? [])
      .filter((message) => (message.source === "user" || message.source === "voice") && !message.control && !message.voiceHandoff)
      .map((message) => ({ answers: message.answers }));
  }

  removeQueuedMessage(threadId: string, clientRequestId: string): boolean {
    const normalized = normalizeClientRequestId(clientRequestId);
    if (!normalized) return false;
    return this.take(
      threadId,
      (message) => this.steeringItems.has(message) || Boolean(message.sideChat) || message.clientRequestId !== normalized
    );
  }

  clearThread(threadId: string): number {
    this.deps.store?.clearThread(threadId);
    const count = this.pendingByThread.get(threadId)?.length ?? 0;
    this.pendingByThread.delete(threadId);
    this.unwokenByThread.delete(threadId);
    if (count > 0) {
      this.deps.onQueueChanged?.(threadId);
      this.emitQueueChanged(threadId);
    }
    return count;
  }

  /** Handoff ids whose queued messages are still waiting to land. */
  queuedHandoffIds(): Set<string> {
    const ids = new Set<string>();
    for (const pending of this.pendingByThread.values()) {
      for (const message of pending) {
        if (message.relay?.handoffId) ids.add(message.relay.handoffId);
      }
    }
    return ids;
  }

  /** Strictly monotonic arrival timestamp for `threadId` so interleaved
   *  persistence sources (e.g. side-chat sends and ordinary queued messages)
   *  preserve FIFO order across restarts even within the same millisecond. */
  nextArrivedAt(threadId: string): string {
    const pending = this.pendingByThread.get(threadId);
    const nowMs = Date.now();
    const lastArrived = pending && pending.length > 0 ? pending[pending.length - 1]!.arrivedAt : undefined;
    const prevMs = lastArrived ? Date.parse(lastArrived) : NaN;
    const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
    return new Date(nextMs).toISOString();
  }

  /** Merges an externally persisted message (such as a waiting side-chat Send)
   *  into `pendingByThread` in ascending arrival order during startup recovery,
   *  without writing to `agent_queued_user_messages` or waking yet. */
  enqueueRecovered(input: SubmitThreadUserMessageInput): void {
    const message: QueuedUserMessage = {
      content: input.content,
      attachments: input.attachments ?? [],
      source: input.source,
      sourceThreadId: input.sourceThreadId ?? null,
      clientRequestId: normalizeClientRequestId(input.clientRequestId),
      relay: input.relay ?? null,
      answers: input.control || input.voiceHandoff ? [] : input.answers ?? [],
      control: input.control ?? null,
      mentions: input.mentions ?? [],
      pageQuotes: input.pageQuotes ?? [],
      arrivedAt: input.arrivedAt ?? this.nextArrivedAt(input.threadId),
      ...(input.sideChat ? { sideChat: input.sideChat } : {}),
      ...(input.voiceHandoff ? { voiceHandoff: input.voiceHandoff } : {})
    };
    ensureQueuedCorrelationId(message);
    const pending = this.pendingByThread.get(input.threadId) ?? [];
    const insertAt = pending.findIndex((existing) => (existing.arrivedAt ?? "") > (message.arrivedAt ?? ""));
    if (insertAt === -1) pending.push(message);
    else pending.splice(insertAt, 0, message);
    this.pendingByThread.set(input.threadId, pending);
  }

  /** At server startup: drop persisted rows for gone/archived/unrecoverable
   *  threads, and flush+wake recoverable idle threads (including any previously
   *  written message whose wake failed before the restart). Busy threads (such
   *  as those already waking for `restart-recovery`) keep their rows until the
   *  next `preStepHook` or turn release flushes them. */
  recoverAtStartup(canRecoverThread: (thread: AgentThread) => boolean = () => true): void {
    const threadIds = new Set<string>([
      ...this.pendingByThread.keys(),
      ...this.unwokenByThread.keys()
    ]);
    for (const threadId of threadIds) {
      const thread = this.deps.agentStore.getThreadById(threadId);
      if (!thread || thread.archivedAt !== null || !canRecoverThread(thread)) {
        try {
          this.clearThread(threadId);
        } catch (err) {
          logError(`queued user message cleanup for ${threadId}`, err);
        }
        continue;
      }
      try {
        this.flushIfIdle(threadId);
      } catch (err) {
        logError(`queued user message recovery for ${threadId}`, err);
        this.deps.wakeScheduler.retryFollowUp?.(threadId, `queued user message recovery for ${threadId}`, err);
      }
    }
  }

  private enqueue(threadId: string, message: QueuedUserMessage, arrivedAt?: string): void {
    // What the user wrote will land after whatever the running turn does
    // next, a new question among it: it answers what is open now.
    if ((message.source === "user" || message.source === "voice") && message.answers.length === 0 && !message.control && !message.voiceHandoff) {
      message.openWhenWritten = this.deps.agentStore.openQuestions(threadId).map((question) => question.id);
    }
    message.arrivedAt = arrivedAt ?? this.nextArrivedAt(threadId);
    ensureQueuedCorrelationId(message);
    // Side chat sends are persisted by SideChatSendStore and re-delivered by
    // SideChatService.recoverAtStartup(); keep a single owner to avoid duplicates.
    if (this.deps.store && !message.sideChat) {
      message.rowId = this.deps.store.enqueue(threadId, message);
    }
    const pending = this.pendingByThread.get(threadId) ?? [];
    pending.push(message);
    this.pendingByThread.set(threadId, pending);
    this.deps.onQueueChanged?.(threadId);
    this.emitQueueChanged(threadId);
  }

  private emitQueueChanged(threadId: string): void {
    this.deps.sse?.emit(SSE_EVENTS.agentQueuedMessagesChanged, {
      threadId,
      queuedMessages: this.listQueued(threadId)
    });
  }

  /** A turn runs: nothing is written now. */
  private isBusy(threadId: string): boolean {
    if (this.deps.wakeScheduler.getRunningWakeForThread?.(threadId)) return true;
    return this.deps.wakeScheduler.isThreadBusy?.(threadId) ?? false;
  }

  /** `onWritten` runs once the message is written, before the broadcast and
   *  the follow-ups. When `persistUnwokenLatestWakeId` is defined (not
   *  `undefined`), wake intent is persisted atomically with the append/dequeue
   *  so a crash after a refused wake still wakes on the next startup. */
  private appendAndBroadcast(
    threadId: string,
    queued: QueuedUserMessage,
    onWritten?: (message: AgentMessage) => void,
    persistUnwokenLatestWakeId?: string | null,
    previewedLandingMetadata?: Record<string, unknown> | null
  ): AgentMessage {
    const message = this.deps.agentStore.transaction(() => {
      const written = this.append(threadId, queued, previewedLandingMetadata);
      if (queued.rowId !== undefined) this.deps.store?.removeById(queued.rowId);
      if (persistUnwokenLatestWakeId !== undefined) {
        this.deps.store?.setUnwoken(threadId, written.id, persistUnwokenLatestWakeId);
      }
      return written;
    });
    onWritten?.(message);
    this.deps.sse?.emit(SSE_EVENTS.agentMessageAppended, { threadId, message });
    this.deps.onMessageAppended?.(threadId, message);
    return message;
  }

  private clearUnwokenState(threadId: string): void {
    this.unwokenByThread.delete(threadId);
    if (!this.deps.store) return;
    try {
      this.deps.store.clearUnwoken(threadId);
    } catch (err) {
      logError(`clear unwoken user message for ${threadId}`, err);
    }
  }

  private buildPreviewContent(
    threadId: string,
    queued: QueuedUserMessage,
    landingMetadata?: Record<string, unknown> | null
  ): AgentMessage["content"] {
    const metadata = {
      ...(queued.answers.length > 0 ? answersMetadata(queued.answers) : {}),
      ...(queued.control ? controlMetadata(queued.control) : {}),
      ...(queued.mentions.length > 0 ? mentionsMetadata(queued.mentions) : {}),
      ...(queued.pageQuotes.length > 0 ? pageQuotesMetadata(queued.pageQuotes) : {}),
      ...(queued.openWhenWritten ? openWhenWrittenMetadata(queued.openWhenWritten) : {}),
      ...(landingMetadata ?? {})
    };
    const content: AgentMessage["content"] = {
      type: "text",
      text: queued.content,
      ...(queued.attachments.length > 0 ? { attachments: queued.attachments } : {}),
      ...(queued.clientRequestId ? { clientRequestId: queued.clientRequestId } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(queued.relay ? { relay: queued.relay } : {}),
      ...(queued.arrivedAt ? { arrivedAt: queued.arrivedAt } : {}),
      ...(queued.sideChat ? { sideChat: queued.sideChat } : {}),
      ...(queued.voiceHandoff ? { voiceHandoff: queued.voiceHandoff } : {})
    };
    return landedAfterWaiting(content, (stood) => this.deps.agentStore.questionsAskedSince(threadId, stood));
  }

  private append(
    threadId: string,
    queued: QueuedUserMessage,
    previewedLandingMetadata?: Record<string, unknown> | null
  ): AgentMessage {
    const metadata = {
      ...(queued.answers.length > 0 ? answersMetadata(queued.answers) : {}),
      ...(queued.control ? controlMetadata(queued.control) : {}),
      ...(queued.mentions.length > 0 ? mentionsMetadata(queued.mentions) : {}),
      ...(queued.pageQuotes.length > 0 ? pageQuotesMetadata(queued.pageQuotes) : {}),
      // One that waited says what stood when it was written.
      ...(queued.openWhenWritten ? openWhenWrittenMetadata(queued.openWhenWritten) : {}),
      ...(this.deps.metadataOnLanding?.(
        threadId,
        { source: queued.source, control: queued.control },
        previewedLandingMetadata
      ) ?? {})
    };
    const content: AgentMessage["content"] = {
      type: "text",
      text: queued.content,
      ...(queued.attachments.length > 0 ? { attachments: queued.attachments } : {}),
      ...(queued.clientRequestId ? { clientRequestId: queued.clientRequestId } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(queued.relay ? { relay: queued.relay } : {}),
      ...(queued.arrivedAt ? { arrivedAt: queued.arrivedAt } : {}),
      ...(queued.sideChat ? { sideChat: queued.sideChat } : {}),
      ...(queued.voiceHandoff ? { voiceHandoff: queued.voiceHandoff } : {})
    };
    return this.deps.agentStore.appendMessage({
      threadId,
      role: "user",
      source: queued.source,
      sourceThreadId: queued.sourceThreadId,
      // And, landing now, which questions were asked since: the asker reads
      // these words right after them.
      content: landedAfterWaiting(content, (stood) => this.deps.agentStore.questionsAskedSince(threadId, stood))
    });
  }
}

function isUserVisibleQueued(message: QueuedUserMessage): boolean {
  return (message.source === "user" || message.source === "voice") && !message.relay && !message.voiceHandoff;
}

function ensureQueuedCorrelationId(message: QueuedUserMessage): void {
  if (!isUserVisibleQueued(message) || message.clientRequestId) return;
  message.clientRequestId = message.rowId !== undefined ? `queued_${message.rowId}` : `queued_${randomUUID()}`;
}

function normalizeClientRequestId(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}
