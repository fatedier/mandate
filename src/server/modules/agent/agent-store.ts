import type { Database } from "bun:sqlite";
import type {
  ActiveWakeDto,
  AgentContextUsageDto,
  AgentMessageDto,
  AgentScope,
  AgentThreadDto,
  AgentWakeDto,
  AgentWakeMetadata,
  AgentWakeReason,
  AgentWakeStatus
} from "../../../shared/api-contracts.js";
import type {
  AgentRole,
  AgentMessageSource,
  AgentMessageContent,
  WakeFailureContent
} from "../../../shared/agent-message-types.js";
import {
  QUESTIONS_TOOL, LEGACY_ASK_TOOL, LEGACY_WITHDRAW_TOOL, skippedOf, withoutQueuedAnswers,
  type AnsweredQuestion, type OpenQuestion, type QueuedAnswer, type QuestionRow
} from "../../../shared/questions.js";
import { CALL_TOOL_NAME } from "../../../shared/deferred-tools.js";
import { newId } from "../../platform/ids.js";
import type { ThreadLabelDto } from "../../../shared/api/agents.js";
import { NOT_IDLE_SUMMARY } from "../../platform/db/activity-sql.js";
import { QuestionIndex, type PersistedQuestionState } from "./question-index.js";
import { ActiveWindows, type ActiveWindowOptions, type ActiveWindowRead } from "./active-window.js";
import { subagentTaskOf, type SubagentTaskMetadata } from "../../../shared/subagent-task.js";
import { indexAgentHistoryMessage, markHistoryIndexIncomplete } from "./history-store.js";
import {
  copyImageBlob,
  dbDataDir,
  ensureImageBlobsPresent,
  externalizeMessageImagesWithBlobs,
  imageBlobIdsInContent
} from "./message-image-blobs.js";
import { stallWatch } from "../../platform/diagnostics/stall-watch.js";
import { recoverInterruptedWakes } from "./wake-recovery.js";
import { AgentThreadStore, type ThreadFallbackState, type ThreadModelSettings } from "./agent-thread-store.js";
import { AgentWakeStore } from "./agent-wake-store.js";
import { AgentMailboxStore, type AgentMailboxItem } from "./agent-mailbox-store.js";

export type {
  AgentScope,
  AgentWakeReason,
  AgentWakeStatus
} from "../../../shared/api-contracts.js";
export type AgentThread = AgentThreadDto;
export type AgentMessage = AgentMessageDto;
export type AgentWake = AgentWakeDto;
export type AgentContextUsage = AgentContextUsageDto;
export type { AgentMailboxItem, ThreadFallbackState, ThreadModelSettings };

/** One persisted self-written runtime-context section baseline entry.
 *  `body: null` and `hash: null` record that the wake cleared the section. */
export interface RuntimeSectionBaselineEntry {
  key: string;
  heading: string;
  body: string | null;
  hash: string | null;
}

/** Per-thread self-write runtime-context baseline tied to the seq of the
 *  latest `runtime-context` message it overlays. */
export interface RuntimeSectionBaseline {
  afterSeq: number;
  sections: RuntimeSectionBaselineEntry[];
}

/** A wake's failure row, read through the failure-only index: a long clean
 *  wake has thousands of rows and none of them is a failure. Pinned with
 *  `indexed by` so an upgraded DB where `idx_agent_messages_wake_seq` was
 *  created later never falls back to walking every row of the wake. */
export const WAKE_FAILURE_STATUS_SQL = `select json_extract(content, '$.status') as status from agent_messages indexed by idx_agent_messages_wake_failure
  where wake_id = ? and source = 'wake-failure' order by seq desc limit 1`;

/** A message row with the reason, start and status of the wake it belongs
 *  to; every query reads `agent_messages m left join agent_wakes w`. */
const MESSAGE_COLUMNS = `m.id, m.thread_id, m.seq, m.role, m.source, m.source_thread_id, m.wake_id,
  w.reason as wake_reason, w.started_at as wake_started_at,
  w.status as wake_status, m.content, m.created_at`;

export type {
  AgentRole,
  AgentMessageSource,
  AgentMessageContent,
  WakeFailureContent,
  AgentMessageAttachment,
  AssistantContent,
  ToolCall
} from "../../../shared/agent-message-types.js";

/** The characters JavaScript's String.prototype.trim removes, for SQLite's trim(X, Y). */
const JS_WHITESPACE = "char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)";

interface AppendMessageInput {
  threadId: string;
  role: AgentRole;
  source: AgentMessageSource;
  content: AgentMessageContent;
  sourceThreadId?: string | null;
  wakeId?: string | null;
  /** When set, insert with this exact seq. */
  seq?: number;
}

interface RawMessage {
  id: string;
  thread_id: string;
  seq: number;
  role: string;
  source: string;
  source_thread_id: string | null;
  wake_id: string | null;
  wake_reason?: string | null;
  wake_started_at?: string | null;
  wake_status?: string | null;
  content: string;
  created_at: string;
}

interface RawCompressionSummaryCursor {
  seq: number;
  content: string;
  created_at: string;
}

/** What rows' stored content weighs, as its length in UTF-16 code units:
 *  what a held window is counted by. */
function contentBytes(rows: RawMessage[]): number {
  return rows.reduce((sum, row) => sum + row.content.length, 0);
}

function toMessage(r: RawMessage): AgentMessage {
  return {
    id: r.id,
    threadId: r.thread_id,
    seq: r.seq,
    role: r.role as AgentRole,
    source: r.source as AgentMessageSource,
    sourceThreadId: r.source_thread_id,
    wakeId: r.wake_id,
    wakeReason: r.wake_reason ? (r.wake_reason as AgentWakeReason) : null,
    wakeStartedAt: r.wake_started_at ?? null,
    ...(r.wake_status === "canceled" ? { wakeInterrupted: true } : {}),
    content: JSON.parse(r.content) as AgentMessageContent,
    createdAt: r.created_at
  };
}

function parsePersistedQuestionState(row: {
  folded_seq: number;
  message_version: number;
  open_json: string;
}): PersistedQuestionState | null {
  try {
    const parsed = JSON.parse(row.open_json) as unknown;
    if (!Array.isArray(parsed)) return null;
    return {
      foldedSeq: row.folded_seq,
      messageVersion: row.message_version,
      open: parsed as OpenQuestion[]
    };
  } catch {
    return null;
  }
}

export class AgentStore {
  private userStatement = new Set<(threadId: string, message: AgentMessage) => void>();
  private readonly questionIndex = new QuestionIndex(this);
  private readonly visibleSeqCache = new Map<string, { lastSeq: number; version: number; lastVisibleSeq: number; lastSaidSeq: number }>();
  private queuedAnswers: (threadId: string) => QueuedAnswer[] = () => [];

  private readonly windows: ActiveWindows;
  private readonly threads: AgentThreadStore;
  private readonly wakes: AgentWakeStore;
  private readonly mailbox: AgentMailboxStore;

  constructor(private db: Database, options: { activeWindow?: ActiveWindowOptions } = {}) {
    this.windows = new ActiveWindows(this, options.activeWindow);
    this.threads = new AgentThreadStore(db);
    this.wakes = new AgentWakeStore(db, (threadId) => this.getLatestCompressionSummary(threadId)?.created_at ?? null);
    this.mailbox = new AgentMailboxStore(db, (input) => this.appendMessage(input));
  }

  /** One write: all of it or none (inside another, a part of that one). */
  transaction<T>(write: () => T): T {
    return this.db.inTransaction ? write() : this.db.transaction(write).immediate();
  }

  /** Every manager thread this store opens, whichever path opened it (a
   *  worker created without one, an adopted project, a fallback): a client
   *  learns of a thread only when it is published. */
  onManagerThreadCreated(listener: (thread: AgentThread) => void): () => void {
    return this.threads.onManagerThreadCreated(listener);
  }

  /** The user's own words stored in a thread, typed or spoken (not what the personal
   *  agent relayed), whichever path stored them. */
  onUserStatement(listener: (threadId: string, message: AgentMessage) => void): () => void {
    this.userStatement.add(listener);
    return () => { this.userStatement.delete(listener); };
  }

  getThreadById(id: string): AgentThread | null {
    return this.threads.getThreadById(id);
  }

  getThreadScope(id: string): AgentScope | null {
    return this.threads.getThreadScope(id);
  }

  /** Drops in-memory caches for deleted threads so long-running processes stay bounded. */
  forgetThreads(ids: readonly string[]): void {
    this.threads.forgetThreads(ids);
    this.questionIndex.forget(ids);
    for (const id of ids) this.visibleSeqCache.delete(id);
  }

  /** The model a thread was switched to (`provider/model`); null: its route's. */
  threadModelOverride(threadId: string): string | null {
    return this.threads.threadModelOverride(threadId);
  }

  /** Monotonic counter of manual thread model changes in this process. */
  threadModelSelectionVersion(threadId: string): number {
    return this.threads.threadModelSelectionVersion(threadId);
  }

  /** Increments the manual model selection version for a thread. */
  bumpThreadModelSelectionVersion(threadId: string): void {
    this.threads.bumpThreadModelSelectionVersion(threadId);
  }

  /** Sets or clears it; false when the thread is gone. */
  setThreadModelOverride(threadId: string, modelRef: string | null): boolean {
    return this.threads.setThreadModelOverride(threadId, modelRef);
  }

  /** The thread's own reasoning effort and service tier; null: its route's. */
  threadModelSettings(threadId: string): ThreadModelSettings {
    return this.threads.threadModelSettings(threadId);
  }

  /** Sets both; null clears back to the route's default. */
  setThreadModelSettings(threadId: string, settings: ThreadModelSettings): void {
    this.threads.setThreadModelSettings(threadId, settings);
  }

  getThreadFallbackState(threadId: string): ThreadFallbackState | null {
    return this.threads.getThreadFallbackState(threadId);
  }

  setThreadFallbackState(threadId: string, state: ThreadFallbackState): void {
    this.threads.setThreadFallbackState(threadId, state);
  }

  clearThreadFallbackState(threadId: string): void {
    this.threads.clearThreadFallbackState(threadId);
  }

  /** Subagent child threads started by `parentThreadId`. */
  listChildSubagentThreadIds(parentThreadId: string): string[] {
    return this.threads.listChildSubagentThreadIds(parentThreadId);
  }

  /** The newest thread of a worker, archived or not: an archived
   *  worker's conversation is archived with it. */
  latestMainThreadId(scope: "worker", scopeId: string): string | null {
    return this.threads.latestMainThreadId(scope, scopeId);
  }

  /** The open personal agent thread, or null before its first use. */
  openPersonalThread(): AgentThread | null {
    return this.threads.openPersonalThread();
  }

  /** The one personal agent thread, created on first use. Never published as a
   *  manager thread: it is not one. */
  getOrCreatePersonalThread(): AgentThread {
    return this.threads.getOrCreatePersonalThread();
  }

  /** Returns the main (user-facing) thread for a scope+scopeId, or null. */
  getThreadByScope(scope: AgentScope, scopeId: string | null): AgentThread | null {
    return this.threads.getThreadByScope(scope, scopeId);
  }

  getThreadsByScopes(
    scope: Exclude<AgentScope, "personal" | "manager">,
    scopeIds: readonly string[]
  ): Map<string, AgentThread> {
    return this.threads.getThreadsByScopes(scope, scopeIds);
  }

  getOrCreateThread(scope: AgentScope, scopeId: string | null): AgentThread {
    return this.threads.getOrCreateThread(scope, scopeId);
  }

  listOpenManagerThreads(): AgentThread[] {
    return this.threads.listOpenManagerThreads();
  }

  /** Newest archived first. */
  listArchivedManagerThreads(): AgentThread[] {
    return this.threads.listArchivedManagerThreads();
  }

  /** The open manager thread the user last wrote in; the newest one when
   *  nobody has written yet; null when none is open. "Last" is insertion
   *  order (rowid), not the timestamp: two writes in one millisecond tie on
   *  created_at, and the later one must win. Creates nothing. */
  latestOpenManagerThread(): AgentThread | null {
    return this.threads.latestOpenManagerThread();
  }

  /** Where a message goes when nobody named a thread: voice started with no
   *  thread open, a report whose owner is gone. When no thread is open it
   *  opens an ordinary one — titled `titleIfNew` when the caller has a name
   *  for it (a report names it after its worker), untitled otherwise (the
   *  manager names it). */
  latestManagerThread(titleIfNew: string | null = null): AgentThread {
    return this.threads.latestManagerThread(titleIfNew);
  }

  /** A title the server picks (a worker's or a project's name) is the
   *  manager's to rename; one the user asked for is not. */
  createManagerThread(title: string | null = null, opts: { titleByUser?: boolean; longLived?: boolean } = {}): AgentThread {
    return this.threads.createManagerThread(title, opts);
  }

  /** A subagent's thread: scope "subagent", its task's id as scope id;
   *  never published as a manager thread. Which conversation it works
   *  for is its task's (background_tasks.parent_thread_id): threads carry no
   *  parent link. One thread per task (the open-thread index). */
  createSubagentThread(taskId: string): AgentThread {
    return this.threads.createSubagentThread(taskId);
  }

  /** The side chats there are (one ends deleted, never archived). */
  listOpenSideChatThreads(): AgentThread[] {
    return this.threads.listOpenSideChatThreads();
  }

  /** A new side chat's thread, empty until copyConversation fills it. Its
   *  scope_id stays null, as a manager thread's does: the open threads'
   *  unique (scope, scope_id) index would allow one side chat per value. */
  createSideChatThread(): AgentThread {
    return this.threads.createSideChatThread();
  }

  /**
   * Copies a conversation as its model reads it now into an empty thread:
   * the system row, then the active window's rows in their order, each with
   * its stored content and time, so the copy renders to the model byte for
   * byte as the original (and the provider's cache of the original serves
   * it). A summary's kept turns point at their copies. Wakes are not copied;
   * nor is anything indexed (a thread this is used for is not searched).
   */
  copyConversation(fromThreadId: string, toThreadId: string): {
    copied: number;
    lastSeq: number;
    copiedSeqByOrigSeq: Map<number, number>;
  } {
    const dataDir = this.dataDir();
    const copiedBlobs = new Set<string>();
    if (dataDir) {
      // Pre-copy image blobs before taking the SQLite write lock so normal
      // forks avoid file I/O while holding the lock.
      for (const message of this.getActiveMessages(fromThreadId)) {
        for (const blobId of imageBlobIdsInContent(message.content)) {
          if (copiedBlobs.has(blobId)) continue;
          if (copyImageBlob(fromThreadId, toThreadId, blobId, dataDir)) copiedBlobs.add(blobId);
        }
      }
    }
    return this.transaction(() => {
      const raw = this.db.prepare(
        `select role, source, source_thread_id, content, created_at from agent_messages where id = ? and thread_id = ?`
      );
      const insert = this.db.prepare(
        `insert into agent_messages
          (id, thread_id, seq, role, source, source_thread_id, wake_id, content, created_at)
         values (?, ?, ?, ?, ?, ?, null, ?, ?)`
      );
      // Rows as stored: the window swaps a kept turn too long to keep whole
      // for its shortened copy, and the copied summary says so again.
      type Stored = { role: string; source: string; source_thread_id: string | null; content: string; created_at: string };
      const copies = new Map<string, string>();
      const copiedSeqByOrigSeq = new Map<number, number>();
      let copied = 0;
      let seq = 0;
      const system = this.getSystemMessage(fromThreadId);
      if (system) {
        const row = raw.get(system.id, fromThreadId) as Stored;
        insert.run(newId("msg"), toThreadId, 0, row.role, row.source, row.source_thread_id, row.content, row.created_at);
        copied += 1;
      }
      for (const message of this.getActiveMessages(fromThreadId)) {
        const row = raw.get(message.id, fromThreadId) as Stored | null;
        if (!row) continue;
        if (dataDir) {
          for (const blobId of imageBlobIdsInContent(message.content)) {
            if (!copiedBlobs.has(blobId)) {
              if (copyImageBlob(fromThreadId, toThreadId, blobId, dataDir)) copiedBlobs.add(blobId);
            }
          }
        }
        const id = newId("msg");
        seq += 1;
        insert.run(id, toThreadId, seq, row.role, row.source, row.source_thread_id, withCopiedRetained(row.content, copies), row.created_at);
        copies.set(message.id, id);
        copiedSeqByOrigSeq.set(message.seq, seq);
        copied += 1;
      }
      // Carry forward any persisted self-write runtime-context baseline with
      // its `afterSeq` remapped to the copied window so forked side chats do
      // not replay stale pre-write notes, tasks, or sticky notes.
      const baseline = this.getRuntimeSectionBaseline(fromThreadId);
      if (baseline) {
        const mappedAfterSeq = copiedSeqByOrigSeq.get(baseline.afterSeq);
        if (mappedAfterSeq !== undefined) {
          this.saveRuntimeSectionBaseline(toThreadId, mappedAfterSeq, baseline.sections);
        }
      }
      return { copied, lastSeq: seq, copiedSeqByOrigSeq };
    });
  }

  /** The user's title: it always wins, and from then on it stays. */
  setThreadTitle(id: string, title: string): void {
    this.threads.setThreadTitle(id, title);
  }

  /** Marks or unmarks an open manager thread as long-lived. */
  setThreadLongLived(id: string, longLived: boolean): void {
    this.threads.setThreadLongLived(id, longLived);
  }

  /** The agent names a thread, or renames it when its task changed: never
   *  over a title the user set. Null when there is no such thread. */
  nameThreadByAgent(id: string, title: string):
    | { kind: "named" | "renamed"; previous: string | null }
    | { kind: "same" }
    | { kind: "user"; title: string }
    | null {
    return this.threads.nameThreadByAgent(id, title);
  }

  /** Only moves forward: a stale tab cannot un-see what another tab saw. */
  markThreadSeen(id: string, seq: number): void {
    this.threads.markThreadSeen(id, seq);
  }

  /** How many tool calls a thread's turns have made: a subagent's steps. */
  countToolCalls(threadId: string): number {
    const row = this.db.prepare(
      `select coalesce(sum(json_array_length(content, '$.toolCalls')), 0) as n from agent_messages
        where thread_id = ? and role = 'assistant' and json_extract(content, '$.type') = 'assistant'`
    ).get(threadId) as { n: number } | null;
    return row?.n ?? 0;
  }

  /** Seq of the newest message a person wrote (typed or spoken); 0 if none.
   *  Silent 3A voice call summary cards are excluded. */
  latestPersonMessageSeq(threadId: string): number {
    const row = this.db.prepare(
      `select max(seq) as seq from agent_messages indexed by idx_agent_messages_person
        where thread_id = ? and role = 'user' and source in ('user', 'voice')
          and json_extract(content, '$.voiceCall') is null`
    ).get(threadId) as { seq: number | null } | null;
    return row?.seq ?? 0;
  }

  /** The newest message before `seq` that a person wrote (typed or spoken)
   *  or the personal agent sent for them (its content carries the relay). */
  latestPersonMessageBefore(threadId: string, seq: number): AgentMessage | null {
    const row = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
       from agent_messages m indexed by idx_agent_messages_person
       left join agent_wakes w on w.id = m.wake_id
       where m.thread_id = ? and m.seq < ? and m.role = 'user' and m.source in ('user', 'voice')
         and json_extract(m.content, '$.voiceCall') is null
       order by m.seq desc
       limit 1`
    ).get(threadId, seq) as RawMessage | null;
    return row ? toMessage(row) : null;
  }

  /** The newest message between `afterSeq` and `beforeSeq` that asked
   *  something of the thread: a person's (typed or spoken, or the personal agent's
   *  relay) or a schedule's wake. */
  latestAskBetween(threadId: string, afterSeq: number, beforeSeq: number): AgentMessage | null {
    const row = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
       from agent_messages m
       left join agent_wakes w on w.id = m.wake_id
       where m.thread_id = ? and m.seq > ? and m.seq < ? and m.role = 'user' and m.source in ('user', 'voice', 'schedule')
         and json_extract(m.content, '$.voiceCall') is null
       order by m.seq desc
       limit 1`
    ).get(threadId, afterSeq, beforeSeq) as RawMessage | null;
    return row ? toMessage(row) : null;
  }

  /** Where the round before `beforeSeq` of the turn `wakeId` began: the seq
   *  of the thread's previous turn's newest message (an assistant message of
   *  another wake, or of none — a reply written outside a wake ends its own
   *  round); 0 when there was none. The user's round is one they spoke in
   *  after it. */
  roundStartSeq(threadId: string, beforeSeq: number, wakeId: string | null): number {
    const row = this.db.prepare(
      `select max(seq) as seq from agent_messages
        where thread_id = ? and seq < ? and role = 'assistant' and (wake_id is null or wake_id is not ?)`
    ).get(threadId, beforeSeq, wakeId) as { seq: number | null } | null;
    return row?.seq ?? 0;
  }

  /** What the user said in the round the reply at `replySeq` ends: the
   *  texts of their own messages, typed or spoken and none the personal agent relayed
   *  or model-generated voice cards/handoffs, after the round began (roundStartSeq)
   *  and before the reply, oldest first; an empty one (an attachment alone) is left out. */
  userWordsInRound(threadId: string, replySeq: number, afterSeq?: number): string[] {
    const reply = afterSeq === undefined
      ? this.db.prepare(`select wake_id from agent_messages where thread_id = ? and seq = ?`).get(threadId, replySeq) as { wake_id: string | null } | null
      : null;
    // A round that a caller bounds itself (a duty thread's, from what it last told).
    const start = afterSeq ?? this.roundStartSeq(threadId, replySeq, reply?.wake_id ?? null);
    const rows = this.db.prepare(
      `select json_extract(content, '$.text') as text
         from agent_messages
        where thread_id = ? and seq > ? and seq < ? and role = 'user' and source in ('user', 'voice')
          and json_extract(content, '$.type') = 'text'
          and json_extract(content, '$.relay') is null
          and json_extract(content, '$.voiceCall') is null
          and json_extract(content, '$.voiceHandoff') is null
        order by seq`
    ).all(threadId, start, replySeq) as Array<{ text: string | null }>;
    return rows.map((row) => (row.text ?? "").trim()).filter(Boolean);
  }

  /** Texts on the user's side of a thread written before `before`, newest
   *  first, empty ones left out: the user's own (typed or spoken, none relayed
   *  or model-authored voice summary/handoff), the ones relayed/handed off by
   *  an agent, or the manager's messages to a worker. */
  textsBefore(threadId: string, kind: "own" | "relayed" | "manager", before: string, limit: number): Array<{ at: string; text: string; handoffId: string | null }> {
    const which = kind === "manager"
      ? `source in ('manager', 'worker-message')`
      : kind === "own"
        ? `source in ('user', 'voice') and json_extract(content, '$.relay') is null and json_extract(content, '$.voiceCall') is null and json_extract(content, '$.voiceHandoff') is null`
        : `source in ('user', 'voice') and (json_extract(content, '$.relay') is not null or json_extract(content, '$.voiceHandoff') is not null)`;
    // Blank as JavaScript's trim sees it, so a row of tabs and newlines takes no place in the limit.
    const rows = this.db.prepare(
      `select created_at, json_extract(content, '$.text') as text,
              coalesce(json_extract(content, '$.relay.handoffId'), json_extract(content, '$.voiceHandoff.handoffId')) as handoff_id
         from agent_messages ${kind === "manager" ? "" : "indexed by idx_agent_messages_person"}
        where thread_id = ? and role = 'user' and ${which}
          and json_extract(content, '$.type') = 'text'
          and trim(coalesce(json_extract(content, '$.text'), ''), ${JS_WHITESPACE}) != ''
          and created_at < ?
        order by seq desc limit ?`
    ).all(threadId, before, limit) as Array<{ created_at: string; text: string; handoff_id: string | null }>;
    return rows.map((row) => ({ at: row.created_at, text: row.text.trim(), handoffId: row.handoff_id }));
  }

  /** The tool calls of a thread's last `limit` steps before `before`,
   *  oldest first, with the step (its message) each was asked in. */
  toolCallsBefore(threadId: string, before: string, limit: number): Array<{ toolCallId: string; toolName: string; args: unknown; messageId: string }> {
    const rows = this.db.prepare(
      `select id, content from agent_messages
        where thread_id = ? and role = 'assistant' and created_at < ?
          and json_array_length(content, '$.toolCalls') > 0
        order by seq desc limit ?`
    ).all(threadId, before, limit) as Array<{ id: string; content: string }>;
    const calls = rows.reverse().flatMap((row) => {
      const content = JSON.parse(row.content) as AgentMessageContent;
      return content.type === "assistant" ? (content.toolCalls ?? []).map((call) => ({ toolCallId: call.toolCallId, toolName: call.toolName, args: call.args, messageId: row.id })) : [];
    });
    return calls;
  }

  /** The conversation's version: moves whenever one of its stored messages
   *  changes after it was written (schema.ts keeps it); 0 before any. */
  messageVersion(threadId: string): number {
    const row = this.db.prepare(`select version from agent_message_versions where thread_id = ?`).get(threadId) as { version: number } | null;
    return row?.version ?? 0;
  }

  messageVersions(threadIds: readonly string[]): Map<string, number> {
    const result = new Map<string, number>();
    if (threadIds.length === 0) return result;
    const rows = this.db.prepare(
      `select thread_id, version from agent_message_versions where thread_id in (select value from json_each(?))`
    ).all(JSON.stringify([...new Set(threadIds)])) as Array<{ thread_id: string; version: number }>;
    for (const row of rows) result.set(row.thread_id, row.version);
    return result;
  }

  /** A transaction is open on this connection: what is read now may be rolled back. */
  uncommitted(): boolean {
    return this.db.inTransaction;
  }

  /** Seq of the conversation's newest row; 0 for an empty one. */
  lastSeq(threadId: string): number {
    const row = this.db.prepare(`select max(seq) as seq from agent_messages where thread_id = ?`).get(threadId) as { seq: number | null } | null;
    return row?.seq ?? 0;
  }

  lastSeqs(threadIds: readonly string[]): Map<string, number> {
    const result = new Map<string, number>();
    if (threadIds.length === 0) return result;
    const rows = this.db.prepare(
      `select ids.value as thread_id,
              (select max(m.seq) from agent_messages m where m.thread_id = ids.value) as seq
       from json_each(?) as ids`
    ).all(JSON.stringify([...new Set(threadIds)])) as Array<{ thread_id: string; seq: number | null }>;
    for (const row of rows) result.set(row.thread_id, row.seq ?? 0);
    return result;
  }

  loadQuestionState(threadId: string): PersistedQuestionState | null {
    const row = this.db.prepare(
      `select folded_seq, message_version, open_json from agent_question_state where thread_id = ?`
    ).get(threadId) as { folded_seq: number; message_version: number; open_json: string } | undefined;
    if (!row) return null;
    return parsePersistedQuestionState(row);
  }

  loadQuestionStates(threadIds: readonly string[]): Map<string, PersistedQuestionState> {
    const result = new Map<string, PersistedQuestionState>();
    if (threadIds.length === 0) return result;
    const rows = this.db.prepare(
      `select thread_id, folded_seq, message_version, open_json
       from agent_question_state
       where thread_id in (select value from json_each(?))`
    ).all(JSON.stringify([...new Set(threadIds)])) as Array<{
      thread_id: string;
      folded_seq: number;
      message_version: number;
      open_json: string;
    }>;
    for (const row of rows) {
      const parsed = parsePersistedQuestionState(row);
      if (parsed) result.set(row.thread_id, parsed);
    }
    return result;
  }

  saveQuestionState(threadId: string, state: PersistedQuestionState): boolean {
    return this.saveQuestionStates([[threadId, state]]);
  }

  /** Opportunistic nonblocking checkpoint write: drops `busy_timeout` to 0 for
   *  the write attempt so an external SQLite writer never stalls status
   *  snapshots or SSE connections; skipped writes retry on the next uncontended read. */
  saveQuestionStates(entries: ReadonlyArray<readonly [string, PersistedQuestionState]>): boolean {
    if (entries.length === 0) return true;
    const prevRow = this.db.prepare("pragma busy_timeout").get() as { timeout?: number } | undefined;
    const prevTimeout = typeof prevRow?.timeout === "number" ? prevRow.timeout : 5000;
    try {
      this.db.exec("pragma busy_timeout = 0");
      this.db.transaction(() => {
        const stmt = this.db.prepare(
          `insert into agent_question_state (thread_id, folded_seq, message_version, open_json)
           values (?, ?, ?, ?)
           on conflict(thread_id) do update set
             folded_seq = excluded.folded_seq,
             message_version = excluded.message_version,
             open_json = excluded.open_json`
        );
        for (const [threadId, state] of entries) {
          stmt.run(threadId, state.foldedSeq, state.messageVersion, JSON.stringify(state.open));
        }
      }).immediate();
      return true;
    } catch {
      return false;
    } finally {
      try {
        this.db.exec(`pragma busy_timeout = ${prevTimeout}`);
      } catch {
        // Ignore if connection was already closed.
      }
    }
  }

  /** The rows after `seq` that can open or close a question, oldest first:
   *  the user's messages that carry answers, the skip rows that name the
   *  questions they closed, and the tool results that name the question tool
   *  (including legacy ask/withdraw rows). The filter only narrows; the fold decides. */
  questionRowsAfter(threadId: string, seq: number): Array<QuestionRow & { seq: number }> {
    const rows = this.db.prepare(
      `select seq, role, source, content, created_at from agent_messages
        where thread_id = ? and seq > ?
          and ((role = 'user' and (json_type(content, '$.metadata.answers') = 'array'
                                   or (source = 'question-skip' and json_type(content, '$.metadata.closedQuestions') = 'array')))
               or (role = 'tool' and (instr(content, '"${QUESTIONS_TOOL}"') > 0
                                      or instr(content, '"${LEGACY_ASK_TOOL}"') > 0
                                      or instr(content, '"${LEGACY_WITHDRAW_TOOL}"') > 0
                                      or (instr(content, '"${CALL_TOOL_NAME}"') > 0
                                          and (instr(content, '"asked":true') > 0 or instr(content, '"withdrawn":true') > 0)))))
        order by seq asc`
    ).all(threadId, seq) as Array<{ seq: number; role: string; source: string; content: string; created_at: string }>;
    return rows.map((r) => ({
      seq: r.seq,
      role: r.role as AgentRole,
      source: r.source as AgentMessageSource,
      content: JSON.parse(r.content) as AgentMessageContent,
      createdAt: r.created_at
    }));
  }

  /** Where the answers come from that the user gave while this conversation's
   *  turn ran: accepted, and not yet rows. */
  setQueuedAnswers(source: (threadId: string) => QueuedAnswer[]): void {
    this.queuedAnswers = source;
  }

  /** The questions asked of the user in a conversation and not yet answered
   *  or taken back. An answer counts from the moment it was accepted: what
   *  waits behind the conversation's running turn is read as it will be once
   *  it lands. */
  openQuestions(threadId: string): OpenQuestion[] {
    const open = withoutQueuedAnswers(this.questionIndex.open(threadId), this.queuedAnswers(threadId));
    if (open.length === 0) return open;
    const skipped = this.queuedSkips(threadId);
    return skipped.size === 0 ? open : open.filter((question) => !skipped.has(question.id));
  }

  /** Bulk version of `openQuestions` for status snapshots and thread lists. */
  openQuestionsMany(threadIds: readonly string[]): Map<string, OpenQuestion[]> {
    const rawByThread = this.questionIndex.openMany(threadIds);
    const result = new Map<string, OpenQuestion[]>();
    const needSkips: string[] = [];
    for (const [threadId, raw] of rawByThread) {
      const open = withoutQueuedAnswers(raw, this.queuedAnswers(threadId));
      result.set(threadId, open);
      if (open.length > 0) needSkips.push(threadId);
    }
    if (needSkips.length > 0) {
      const skipsByThread = this.queuedSkipsMany(needSkips);
      for (const threadId of needSkips) {
        const skipped = skipsByThread.get(threadId);
        if (!skipped || skipped.size === 0) continue;
        result.set(threadId, result.get(threadId)!.filter((question) => !skipped.has(question.id)));
      }
    }
    return result;
  }

  /** The questions skipped while the conversation's turn ran: the row that
   *  says so waits in its mailbox for the turn's next step. */
  private queuedSkips(threadId: string): Set<string> {
    const rows = this.db.prepare(
      `select content from agent_mailbox
        where thread_id = ? and status = 'queued' and source = 'question-skip'`
    ).all(threadId) as Array<{ content: string }>;
    return new Set(rows.flatMap((row) => skippedOf({ role: "user", source: "question-skip", content: JSON.parse(row.content) as AgentMessageContent })));
  }

  private queuedSkipsMany(threadIds: readonly string[]): Map<string, Set<string>> {
    const byThread = new Map<string, Set<string>>();
    if (threadIds.length === 0) return byThread;
    const rows = this.db.prepare(
      `select thread_id, content from agent_mailbox
        where thread_id in (select value from json_each(?))
          and status = 'queued' and source = 'question-skip'`
    ).all(JSON.stringify([...new Set(threadIds)])) as Array<{ thread_id: string; content: string }>;
    for (const row of rows) {
      const ids = skippedOf({ role: "user", source: "question-skip", content: JSON.parse(row.content) as AgentMessageContent });
      if (ids.length === 0) continue;
      let set = byThread.get(row.thread_id);
      if (!set) {
        set = new Set<string>();
        byThread.set(row.thread_id, set);
      }
      for (const id of ids) set.add(id);
    }
    return byThread;
  }

  /** The questions open in a conversation's rows now that are not among
   *  `stood`: what a message that waited lands after without answering. */
  questionsAskedSince(threadId: string, stood: ReadonlySet<string>): AnsweredQuestion[] {
    return this.questionIndex.open(threadId)
      .filter((question) => !stood.has(question.id))
      .map((question) => ({ id: question.id, question: question.question }));
  }

  /** The thread's latest end-of-turn reply: its newest assistant row with
   *  words, no tool call, and not words its turn went on after (endTurn
   *  false), among its last 20 assistant rows. Walks backwards and stops at
   *  the first match so the common case reads 1 row instead of 20. */
  latestReply(threadId: string): AgentMessage | null {
    const statement = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
       from agent_messages m
       left join agent_wakes w on w.id = m.wake_id
       where m.thread_id = ? and m.role = 'assistant'
       order by m.seq desc
       limit 20`
    );
    try {
      for (const row of statement.iterate(threadId) as Iterable<RawMessage>) {
        const message = toMessage(row);
        const content = message.content;
        if (content.type === "assistant" && content.text?.trim() && !content.toolCalls?.length && content.endTurn !== false) return message;
      }
      return null;
    } finally {
      statement.finalize();
    }
  }

  /** The thread's latest end of a turn, words or none: its newest assistant
   *  row with no tool call that its turn did not go on after, among its
   *  last 20. A turn that ended saying nothing ends on an empty one. */
  latestTurnEnd(threadId: string): AgentMessage | null {
    const statement = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
       from agent_messages m
       left join agent_wakes w on w.id = m.wake_id
       where m.thread_id = ? and m.role = 'assistant'
       order by m.seq desc
       limit 20`
    );
    try {
      for (const row of statement.iterate(threadId) as Iterable<RawMessage>) {
        const message = toMessage(row);
        if (endsItsTurn(message)) return message;
      }
      return null;
    } finally {
      statement.finalize();
    }
  }

  /** Seq of the newest row a person reads: assistant text, a worker's report
   *  to its manager, or a notice to the personal agent that something it
   *  waited on stopped (its turn may then say nothing). Walks back from the
   *  end, so it stops early. "Text" is decided by JavaScript's trim(), as the
   *  chat decides it (SQLite's trim keeps Unicode spaces such as U+00A0).
   *  Stopping early leaves the statement mid-read, and bun:sqlite resets it
   *  only when it is finalized: until then the connection keeps a read
   *  snapshot, and every write after another connection's commit (an agent
   *  running sqlite3) fails SQLITE_BUSY_SNAPSHOT. So it is finalized here. */
  lastVisibleSeq(threadId: string): number {
    return this.lastVisibleAndSaidSeq(threadId).lastVisibleSeq;
  }

  /** Seq of the newest row of the conversation's own words to the user: as
   *  lastVisibleSeq, without the notices of other threads. What needs the
   *  user wakes the personal agent, and its reply is what tells them. */
  lastSaidSeq(threadId: string): number {
    return this.lastVisibleAndSaidSeq(threadId).lastSaidSeq;
  }

  /** Computes `lastVisibleSeq` and `lastSaidSeq` in a single backward scan,
   *  cached by `(lastSeq, messageVersion)` so repeated status broadcasts on
   *  an unchanged thread do zero backward walks. */
  lastVisibleAndSaidSeq(threadId: string): { lastVisibleSeq: number; lastSaidSeq: number } {
    const lastSeq = this.lastSeq(threadId);
    const version = this.messageVersion(threadId);
    const cached = this.visibleSeqCache.get(threadId);
    if (cached && cached.lastSeq === lastSeq && cached.version === version) {
      return { lastVisibleSeq: cached.lastVisibleSeq, lastSaidSeq: cached.lastSaidSeq };
    }
    let lastVisibleSeq = 0;
    let lastSaidSeq = 0;
    if (lastSeq > 0) {
      const statement = this.db.prepare(
        `select seq, source, json_extract(content, '$.text') as text from agent_messages
          where thread_id = ? and (source in ('worker-report', 'thread-notice') or role = 'assistant')
          order by seq desc`
      );
      try {
        for (const r of statement.iterate(threadId) as Iterable<{ seq: number; source: string; text: unknown }>) {
          const visible = r.source === "worker-report" || (typeof r.text === "string" && r.text.trim().length > 0);
          if (!visible) continue;
          if (lastVisibleSeq === 0) lastVisibleSeq = r.seq;
          if (r.source !== "thread-notice") {
            lastSaidSeq = r.seq;
            break;
          }
        }
      } finally {
        statement.finalize();
      }
    }
    if (!this.uncommitted()) {
      this.visibleSeqCache.set(threadId, { lastSeq, version, lastVisibleSeq, lastSaidSeq });
    }
    return { lastVisibleSeq, lastSaidSeq };
  }

  /** How a wake's failure row says it ended (cut_off on a wake whose own
   *  status is finished), or null when it left none. */
  wakeFailureStatus(wakeId: string): WakeFailureContent["status"] | null {
    const r = this.db.prepare(WAKE_FAILURE_STATUS_SQL).get(wakeId) as { status: unknown } | undefined;
    const status = r?.status;
    return status === "error" || status === "stuck" || status === "cut_off" ? status : null;
  }

  /** Bulk version of `wakeFailureStatus` using `idx_agent_messages_wake_failure`. */
  wakeFailureStatuses(wakeIds: readonly string[]): Map<string, WakeFailureContent["status"]> {
    const result = new Map<string, WakeFailureContent["status"]>();
    if (wakeIds.length === 0) return result;
    const rows = this.db
      .prepare(
        `with latest as (
           select ids.value as wake_id, (
             select json_extract(m.content, '$.status')
             from agent_messages m indexed by idx_agent_messages_wake_failure
             where m.wake_id = ids.value and m.source = 'wake-failure'
             order by m.seq desc limit 1
           ) as status
           from json_each(?) as ids
         )
         select wake_id, status from latest where status in ('error', 'stuck', 'cut_off')`
      )
      .all(JSON.stringify([...new Set(wakeIds)])) as Array<{ wake_id: string; status: WakeFailureContent["status"] }>;
    for (const row of rows) {
      result.set(row.wake_id, row.status);
    }
    return result;
  }

  /** The thread's newest message's time; an idle compaction's summary is
   *  not activity (it moves no thread up the list). */
  lastActivityAt(threadId: string): string | null {
    const r = this.db.prepare(
      `select created_at from agent_messages where thread_id = ? and ${NOT_IDLE_SUMMARY} order by seq desc limit 1`
    ).get(threadId) as { created_at: string } | undefined;
    return r?.created_at ?? null;
  }

  /** Bulk version of `lastActivityAt` for a batch of threads. */
  lastActivityAts(threadIds: readonly string[]): Map<string, string> {
    const result = new Map<string, string>();
    if (threadIds.length === 0) return result;
    const rows = this.db
      .prepare(
        `select ids.value as thread_id, (
           select m.created_at
           from agent_messages m
           where m.thread_id = ids.value and ${NOT_IDLE_SUMMARY}
           order by m.seq desc limit 1
         ) as created_at
         from json_each(?) as ids`
      )
      .all(JSON.stringify([...new Set(threadIds)])) as Array<{ thread_id: string; created_at: string | null }>;
    for (const row of rows) {
      if (row.created_at !== null) result.set(row.thread_id, row.created_at);
    }
    return result;
  }

  /** When a worker in the project last had a message, archived workers too;
   *  null when none has. With `since`, a worker archived before then is not
   *  read: it has said nothing since (most of a project's workers are). */
  lastWorkerMessageAtInProject(projectId: string, since: string | null = null): string | null {
    const r = this.db.prepare(`
      select max((select m.created_at from agent_messages m where m.thread_id = t.id and ${NOT_IDLE_SUMMARY} order by m.seq desc limit 1)) as at
      from workers wk indexed by idx_workers_project_archived
      cross join agent_threads t indexed by idx_agent_threads_scope_id
        on t.scope = 'worker' and t.scope_id = wk.id
      where wk.project_id = ?
        and (?2 is null or wk.archived_at is null or wk.archived_at >= ?2)
    `).get(projectId, since) as { at: string | null } | undefined;
    return r?.at ?? null;
  }

  /** What a subagent's thread was handed with its task (its first
   *  message's metadata), or null. */
  subagentTaskOfThread(threadId: string): SubagentTaskMetadata | null {
    const r = this.db.prepare(
      `select content from agent_messages where thread_id = ? and source = 'subagent-task' order by seq asc limit 1`
    ).get(threadId) as { content: string } | undefined;
    if (!r) return null;
    try {
      return subagentTaskOf(JSON.parse(r.content) as AgentMessageContent);
    } catch {
      return null;
    }
  }

  /** First non-empty line of the first message the user wrote. */
  firstUserLine(threadId: string, afterSeq = -1): string | null {
    const r = this.db.prepare(
      `select json_extract(content, '$.text') as text from agent_messages indexed by idx_agent_messages_person
        where thread_id = ? and role = 'user' and source in ('user', 'voice') and source = 'user' and seq > ?
        order by seq asc limit 1`
    ).get(threadId, afterSeq) as { text: string | null } | undefined;
    const line = (r?.text ?? "").split("\n").map((l) => l.trim()).find((l) => l.length > 0);
    return line ?? null;
  }

  /** Every step reads it. A thread has one, at seq 0 (ensureSystemMessage),
   *  so `seq` alone orders it: a tie-breaker past `seq` would make SQLite sort
   *  the whole thread before taking the first row. */
  getSystemMessage(threadId: string): AgentMessage | null {
    const r = this.db
      .prepare(
        `select ${MESSAGE_COLUMNS}
       from agent_messages m indexed by idx_agent_messages_system
       left join agent_wakes w on w.id = m.wake_id
       where m.thread_id = ? and m.role = 'system' and m.source = 'self'
       order by m.seq asc
       limit 1`
      )
      .get(threadId) as RawMessage | undefined;
    return r ? toMessage(r) : null;
  }

  ensureSystemMessage(threadId: string, text: string): AgentMessage | null {
    const content = text.trim();
    if (!content) return null;
    const existing = this.getSystemMessage(threadId);
    if (existing) {
      if (existing.content.type === "text" && existing.content.text === content) {
        return existing;
      }
      // The prompt template changed since this thread was created. Templates
      // are static (dynamic state travels via runtime context), so a
      // difference means a shipped policy/prompt upgrade — replace in place
      // so long-lived threads pick it up at their next wake instead of
      // staying frozen on the old text forever.
      this.db
        .prepare("update agent_messages set content = ? where id = ?")
        .run(JSON.stringify({ type: "text", text: content }), existing.id);
      return this.getSystemMessage(threadId);
    }
    return this.appendMessage({
      threadId,
      role: "system",
      source: "self",
      seq: 0,
      content: { type: "text", text: content }
    });
  }

  archiveThread(id: string): void {
    this.threads.archiveThread(id);
  }

  /** Side chats a restart caught being ended (one is archived only for its
   *  end, then deleted): open again, so they can be sent or discarded. */
  reopenSideChatsBeingEnded(except: ReadonlySet<string> = new Set()): number {
    return this.threads.reopenSideChatsBeingEnded(except);
  }

  /** Open again: a side chat whose end was refused while its work stopped. */
  unarchiveThread(id: string): void {
    this.threads.unarchiveThread(id);
  }

  restoreMainThread(scope: AgentScope, scopeId: string | null): AgentThread | null {
    return this.threads.restoreMainThread(scope, scopeId);
  }

  /** A thread's labels, in the order they were put on. */
  threadLabels(threadId: string): ThreadLabelDto[] {
    return this.threads.threadLabels(threadId);
  }

  /** The spelling some thread already has for a name; null when none has it. */
  threadLabelSpelling(name: string): string | null {
    return this.threads.threadLabelSpelling(name);
  }

  /** A label on a thread, or its author changed when it is there. */
  putThreadLabel(threadId: string, name: string, by: ThreadLabelDto["by"], at: string): void {
    this.threads.putThreadLabel(threadId, name, by, at);
  }

  removeThreadLabel(threadId: string, name: string): boolean {
    return this.threads.removeThreadLabel(threadId, name);
  }

  /** Removes a thread's messages for good, the rows only (what search holds
   *  of them is the caller's). The highest seq among them is kept as the
   *  thread's floor, so one removed from the end does not hand its seq to the
   *  next message appended.
   *
   *  Each row by its id: planned without statistics, `thread_id = ?` beside
   *  a list of ids walks every row of the thread, which in a long
   *  conversation held the server for seconds. */
  removeMessages(threadId: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.transaction(() => {
      const seqOf = this.db.prepare(`select seq from agent_messages where id = ? and thread_id = ?`);
      let top: number | null = null;
      for (const id of ids) {
        const row = seqOf.get(id, threadId) as { seq: number } | null;
        if (row && (top === null || row.seq > top)) top = row.seq;
      }
      if (top === null) return;
      const remove = this.db.prepare(`delete from agent_messages where id = ? and thread_id = ?`);
      for (const id of ids) remove.run(id, threadId);
      this.db
        .prepare(`insert into agent_message_seq_floors (thread_id, seq) values (?, ?) on conflict(thread_id) do update set seq = max(seq, excluded.seq)`)
        .run(threadId, top);
    });
  }

  /** Data directory backing this store's SQLite file, or null for `:memory:`. */
  dataDir(): string | null {
    return dbDataDir(this.db);
  }

  appendMessage(input: AppendMessageInput): AgentMessage {
    const id = newId("msg");
    const now = new Date().toISOString();
    const dataDir = this.dataDir();
    // Externalize image binaries before taking the SQLite write lock so file
    // I/O never stalls concurrent database writers.
    const { content: persistedContent, blobs } = externalizeMessageImagesWithBlobs(input.threadId, input.content, dataDir);
    // The thread's last seq is read and the row written under one write lock:
    // a second connection appending to the thread in between would otherwise
    // take the same seq. Above every stored row, and above any that was
    // deleted from the end (removeMessages): a seq is never given twice.
    this.transaction(() => {
      ensureImageBlobsPresent(input.threadId, blobs, dataDir);
      const seq = input.seq ?? (this.db
        .prepare(
          `select max(
             coalesce((select max(seq) from agent_messages where thread_id = ?1), 0),
             coalesce((select seq from agent_message_seq_floors where thread_id = ?1), 0)
           ) + 1 as next`
        )
        .get(input.threadId) as { next: number }).next;
      this.db
        .prepare(
          `insert into agent_messages
          (id, thread_id, seq, role, source, source_thread_id, wake_id, content, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.threadId,
          seq,
          input.role,
          input.source,
          input.sourceThreadId ?? null,
          input.wakeId ?? null,
          JSON.stringify(persistedContent),
          now
        );
    });
    const message = this.getMessageById(id)!;
    if (input.role === "user" && (input.source === "user" || input.source === "voice")
      && input.content.type === "text" && !input.content.relay && !input.content.voiceCall && !input.content.voiceHandoff && input.content.text.trim()) {
      for (const listener of this.userStatement) listener(input.threadId, message);
    }
    try {
      // Its words are segmented and indexed here, as it is written: a large
      // tool output costs more than its row.
      stallWatch.run("history index message", () => indexAgentHistoryMessage(this.db, message));
    } catch {
      // History search is best-effort; search-time backfill repairs misses.
      markHistoryIndexIncomplete(this.db);
    }
    return message;
  }

  getMessageById(id: string): AgentMessage | null {
    const r = this.db
      .prepare(
        `select ${MESSAGE_COLUMNS}
       from agent_messages m
       left join agent_wakes w on w.id = m.wake_id
       where m.id = ?`
      )
      .get(id) as RawMessage | undefined;
    return r ? toMessage(r) : null;
  }

  /** The thread's active window: what came after its latest summary, and the
   *  user's turns that summary kept. Held between reads (active-window.ts):
   *  what a fresh read gives, read again only where it changed. */
  getActiveMessages(threadId: string): AgentMessage[] {
    return this.windows.get(threadId);
  }

  /** The windows held now: how many, and what they weigh (contentBytes). */
  heldWindows(): { threads: number; bytes: number } {
    return this.windows.held();
  }

  /** The active window as a full read gives it now. */
  readActiveWindow(threadId: string): ActiveWindowRead {
    const ownSummary = this.getLatestCompressionSummary(threadId);
    return this.getOwnActiveMessages(
      threadId,
      ownSummary?.seq ?? null,
      retainedFromSummaryRow(ownSummary)
    );
  }

  /** The window's rows after `seq` (never the system instruction), in its order. */
  activeRowsAfter(threadId: string, seq: number): ActiveWindowRead {
    const rows = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
         from agent_messages m
         left join agent_wakes w on w.id = m.wake_id
         where m.thread_id = ? and m.role != 'system' and m.seq > ?
         order by m.seq asc, m.created_at asc, m.id asc`
    ).all(threadId, seq) as RawMessage[];
    return { messages: rows.map(toMessage), bytes: contentBytes(rows) };
  }

  private getOwnActiveMessages(
    threadId: string,
    lastSummarySeq: number | null,
    retained: Array<{ id: string; truncatedText?: string }> = []
  ): ActiveWindowRead {
    const columns = MESSAGE_COLUMNS;
    const order = `order by m.seq asc, m.created_at asc, m.id asc`;
    if (lastSummarySeq === null) {
      const rows = this.db.prepare(
        `select ${columns}
           from agent_messages m
           left join agent_wakes w on w.id = m.wake_id
           where m.thread_id = ? and m.role != 'system'
           ${order}`
      ).all(threadId) as RawMessage[];
      return { messages: rows.map(toMessage), bytes: contentBytes(rows) };
    }
    // Two reads, not one `or`: with a score or more of kept ids SQLite would
    // rather walk every row of the thread (tens of thousands for the personal agent)
    // than look each id up. The rows from the summary on are a range of the
    // (thread, seq) index; the kept turns, all before it, are looked up by id,
    // `+m.thread_id` keeping the thread filter off the index so it cannot be
    // chosen. The thread filter stays: a kept id of another thread would pull
    // that thread's user text into this prompt. Kept rows come first, in the
    // same order the range uses.
    const ranged = this.db.prepare(
      `select ${columns}
         from agent_messages m
         left join agent_wakes w on w.id = m.wake_id
         where m.thread_id = ? and m.role != 'system' and m.seq >= ?
         ${order}`
    ).all(threadId, lastSummarySeq) as RawMessage[];
    const ids = retained.map((entry) => entry.id);
    const kept = ids.length === 0 ? [] : this.db.prepare(
      `select ${columns}
         from agent_messages m
         left join agent_wakes w on w.id = m.wake_id
         where m.id in (${ids.map(() => "?").join(",")}) and +m.thread_id = ? and m.role != 'system' and m.seq < ?
         ${order}`
    ).all(...ids, threadId, lastSummarySeq) as RawMessage[];
    const rows = [...kept, ...ranged];
    // A retained turn too large to keep whole carries a truncated copy. Swap
    // only its text: identity, ordering and provenance still come from the real
    // row, and the stored row is never modified.
    const truncated = new Map(
      retained
        .filter((entry) => typeof entry.truncatedText === "string")
        .map((entry) => [entry.id, entry.truncatedText as string])
    );
    const messages = rows.map(toMessage).map((message) => {
      const text = truncated.get(message.id);
      if (text === undefined || message.content.type !== "text") return message;
      return { ...message, content: { ...message.content, text } };
    });
    return { messages, bytes: contentBytes(rows) };
  }

  /** Whether the user's message sent with this request id is in the thread:
   *  read among the thread's own messages from the user (their index). */
  hasUserMessageWithRequestId(threadId: string, clientRequestId: string): boolean {
    const row = this.db
      .prepare(
        `select 1 as found from agent_messages indexed by idx_agent_messages_person
          where thread_id = ? and role = 'user' and source in ('user', 'voice')
            and json_extract(content, '$.clientRequestId') = ?
          limit 1`
      )
      .get(threadId, clientRequestId) as { found: number } | null;
    return row !== null;
  }

  /** Whether a thread has been compacted at least `n` times: its summaries
   *  counted on their own index, stopping at `n`, never its other rows. */
  hasCompactions(threadId: string, n: number): boolean {
    const row = this.db
      .prepare(
        `select count(*) as n from (
         select 1 from agent_messages indexed by idx_agent_messages_compression
          where thread_id = ? and source = 'compression' and role != 'system'
            and json_extract(content, '$.type') = 'summary'
          limit ?)`
      )
      .get(threadId, n) as { n: number };
    return row.n >= n;
  }

  private getLatestCompressionSummary(threadId: string): RawCompressionSummaryCursor | null {
    // The summaries' own index, newest first, stopping at the first summary:
    // never the thread's other rows, nor its older summaries. Named, as with
    // (thread_id, seq) unique SQLite rates the thread's whole index as good.
    const row = this.db
      .prepare(
        `select seq, content, created_at
       from agent_messages indexed by idx_agent_messages_compression
       where thread_id = ? and source = 'compression' and role != 'system'
         and json_extract(content, '$.type') = 'summary'
       order by seq desc, created_at desc, id desc
       limit 1`
      )
      .get(threadId) as RawCompressionSummaryCursor | null;
    return row ?? null;
  }

  /** The tools a turn called, by name, in the order its results were
   *  written: read by the turn's own rows (its wake's index). */
  toolNamesOfWake(threadId: string, wakeId: string): string[] {
    const rows = this.db.prepare(
      `select json_extract(content, '$.toolName') as name from agent_messages
        where wake_id = ? and +thread_id = ? and role = 'tool'
        order by seq, created_at, id`
    ).all(wakeId, threadId) as Array<{ name: unknown }>;
    return rows.flatMap((row) => (typeof row.name === "string" && row.name ? [row.name] : []));
  }

  /** The tool calls (name + args) a turn emitted, in order: read by the
   *  turn's own rows (its wake's index). */
  toolCallsOfWake(threadId: string, wakeId: string): Array<{ toolName: string; args: unknown }> {
    const rows = this.db.prepare(
      `select json_extract(content, '$.toolCalls') as calls from agent_messages
        where wake_id = ? and +thread_id = ? and role = 'assistant'
          and json_extract(content, '$.toolCalls') is not null
        order by seq, created_at, id`
    ).all(wakeId, threadId) as Array<{ calls: unknown }>;
    const out: Array<{ toolName: string; args: unknown }> = [];
    for (const row of rows) {
      if (typeof row.calls !== "string") continue;
      let parsed: unknown;
      try { parsed = JSON.parse(row.calls); } catch { continue; }
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (item && typeof item === "object" && typeof (item as { toolName?: unknown }).toolName === "string") {
          out.push({ toolName: (item as { toolName: string }).toolName, args: (item as { args?: unknown }).args });
        }
      }
    }
    return out;
  }

  getRuntimeSectionBaseline(threadId: string): RuntimeSectionBaseline | null {
    const row = this.db.prepare(
      `select after_seq, sections from agent_runtime_section_baselines where thread_id = ?`
    ).get(threadId) as { after_seq: number; sections: string } | null;
    if (!row || typeof row.after_seq !== "number") return null;
    let parsed: unknown;
    try { parsed = JSON.parse(row.sections); } catch { return null; }
    if (!Array.isArray(parsed)) return null;
    const sections: RuntimeSectionBaselineEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const rec = item as Record<string, unknown>;
      if (typeof rec.key !== "string" || typeof rec.heading !== "string") return null;
      if (rec.body !== null && typeof rec.body !== "string") return null;
      if (rec.hash !== null && typeof rec.hash !== "string") return null;
      sections.push({ key: rec.key, heading: rec.heading, body: rec.body, hash: rec.hash });
    }
    return { afterSeq: row.after_seq, sections };
  }

  saveRuntimeSectionBaseline(
    threadId: string,
    afterSeq: number,
    sections: readonly RuntimeSectionBaselineEntry[]
  ): void {
    this.db.prepare(
      `insert into agent_runtime_section_baselines (thread_id, after_seq, sections, updated_at)
       values (?, ?, ?, ?)
       on conflict(thread_id) do update set
         after_seq = excluded.after_seq,
         sections = excluded.sections,
         updated_at = excluded.updated_at`
    ).run(threadId, afterSeq, JSON.stringify(sections), new Date().toISOString());
  }

  clearRuntimeSectionBaseline(threadId: string): void {
    this.db.prepare(`delete from agent_runtime_section_baselines where thread_id = ?`).run(threadId);
  }

  /** The newest reply with words a turn wrote in a thread, trimmed; null
   *  when it wrote none. Read by the turn's own rows (its wake's index),
   *  whatever the conversation's length. */
  latestAssistantTextOfWake(threadId: string, wakeId: string): string | null {
    // `+thread_id`: a wake's rows are a handful, its thread's are thousands;
    // with no statistics SQLite would rather walk the thread for the order.
    // Newest first by the turn's (wake, seq) index, stopping at the first
    // with words: a long turn's rows are not all read and sorted. Stopped
    // early, the statement is finalized, as lastVisibleSeq's is: a statement
    // left mid-read keeps the connection's read snapshot open.
    const statement = this.db.prepare(
      `select json_extract(content, '$.text') as text from agent_messages
        where wake_id = ? and +thread_id = ? and role = 'assistant' and json_extract(content, '$.type') = 'assistant'
        order by seq desc, created_at desc, id desc`
    );
    try {
      for (const row of statement.iterate(wakeId, threadId) as Iterable<{ text: unknown }>) {
        const text = typeof row.text === "string" ? row.text.trim() : "";
        if (text) return text;
      }
      return null;
    } finally {
      statement.finalize();
    }
  }

  /** A thread's messages newest first, handed to `visit` one at a time until
   *  it returns false: a caller after the latest few reads those, whatever
   *  the thread's length. Only rows after `afterSeq` and before `beforeSeq`,
   *  and of `roles`, when given. The statement is finalized however the walk
   *  ends: a read left open keeps a read snapshot (see lastVisibleSeq). */
  forEachNewestFirst(
    threadId: string,
    visit: (message: AgentMessage) => boolean,
    range: { afterSeq?: number; beforeSeq?: number; roles?: readonly AgentMessage["role"][] } = {}
  ): void {
    const roles = range.roles ?? [];
    const statement = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
         from agent_messages m
         left join agent_wakes w on w.id = m.wake_id
         where m.thread_id = ? and m.seq > ? and m.seq < ?${roles.length > 0 ? ` and m.role in (${roles.map(() => "?").join(", ")})` : ""}
         order by m.seq desc, m.created_at desc, m.id desc`
    );
    try {
      const rows = statement.iterate(threadId, range.afterSeq ?? Number.MIN_SAFE_INTEGER, range.beforeSeq ?? Number.MAX_SAFE_INTEGER, ...roles) as Iterable<RawMessage>;
      for (const row of rows) {
        if (!visit(toMessage(row))) return;
      }
    } finally {
      statement.finalize();
    }
  }

  /** The newest message the user wrote in a thread, typed or spoken, whose
   *  words `matches`: what a memory that claims the user's words is checked
   *  against, and dated by. What the personal agent sent for them carries its
   *  words, not theirs. Read newest first, stopping at the match; only rows
   *  after `afterSeq` when given. Also the newest such row's seq, so a caller
   *  that asks again reads only what came since. */
  newestUserStatement(
    threadId: string,
    matches: (text: string) => boolean,
    afterSeq = 0
  ): { said: { text: string; at: string } | null; newestSeq: number } {
    // The words alone: a message's attachments are most of its bytes.
    const statement = this.db.prepare(`
      select seq, json_extract(content, '$.type') as type, json_extract(content, '$.text') as text,
             json_extract(content, '$.relay') as relay,
             json_extract(content, '$.voiceCall') as voice_call,
             json_extract(content, '$.voiceHandoff') as voice_handoff,
             created_at as at
        from agent_messages indexed by idx_agent_messages_person
        where thread_id = ? and role = 'user' and source in ('user', 'voice') and seq > ?
        order by seq desc, created_at desc, id desc
    `);
    let newestSeq = afterSeq;
    try {
      const rows = statement.iterate(threadId, afterSeq) as Iterable<{
        seq: number;
        type: unknown;
        text: unknown;
        relay: unknown;
        voice_call: unknown;
        voice_handoff: unknown;
        at: string;
      }>;
      for (const row of rows) {
        newestSeq = Math.max(newestSeq, row.seq);
        if (row.type !== "text" || row.relay || row.voice_call || row.voice_handoff || typeof row.text !== "string" || !row.text.trim()) continue;
        if (matches(row.text)) return { said: { text: row.text, at: row.at }, newestSeq };
      }
      return { said: null, newestSeq };
    } finally {
      statement.finalize();
    }
  }

  /** A thread's turns that finished at or after `since` and that one of
   *  `reasons` started, in the order they started. */
  wakeIdsFinishedSince(threadId: string, since: string, reasons: readonly string[]): string[] {
    return this.wakes.wakeIdsFinishedSince(threadId, since, reasons);
  }

  /** Whether `wakeId` on `threadId` consumed a `voiceHandoff` user message
   *  belonging to `callId` (directly, via queued flush, or mid-wake between
   *  steps). Compares message sequence bounds against earlier wakes so an
   *  active typed turn that ended before a queued handoff flushed never claims
   *  the handoff's wake, while a running wake that flushed the handoff between
   *  steps does. */
  wakeConsumedVoiceHandoff(threadId: string, wakeId: string, callId: string): boolean {
    const wakeRow = this.db.prepare(
      "select rowid, status, trigger_message_id from agent_wakes where id = ? and thread_id = ?"
    ).get(wakeId, threadId) as { rowid: number; status: string; trigger_message_id: string | null } | null;
    if (!wakeRow) return false;

    const triggerSeq = wakeRow.trigger_message_id
      ? ((this.db.prepare("select seq from agent_messages where id = ? and thread_id = ?").get(wakeRow.trigger_message_id, threadId) as { seq: number } | null)?.seq ?? 0)
      : 0;
    const maxOwnSeq = (this.db.prepare(
      "select max(seq) as seq from agent_messages where thread_id = ? and wake_id = ?"
    ).get(threadId, wakeId) as { seq: number | null } | null)?.seq ?? 0;
    const runningMaxSeq = wakeRow.status === "running"
      ? ((this.db.prepare("select max(seq) as seq from agent_messages where thread_id = ?").get(threadId) as { seq: number | null } | null)?.seq ?? 0)
      : 0;
    const upperSeq = Math.max(triggerSeq, maxOwnSeq, runningMaxSeq);
    if (upperSeq <= 0) return false;

    const prevMsgSeq = (this.db.prepare(
      `select max(m.seq) as seq
         from agent_messages m
         join agent_wakes w on w.id = m.wake_id
        where m.thread_id = ? and w.thread_id = ? and w.rowid < ?`
    ).get(threadId, threadId, wakeRow.rowid) as { seq: number | null } | null)?.seq ?? 0;
    const prevTriggerSeq = (this.db.prepare(
      `select max(m.seq) as seq
         from agent_wakes w
         join agent_messages m on m.id = w.trigger_message_id
        where w.thread_id = ? and w.rowid < ?`
    ).get(threadId, wakeRow.rowid) as { seq: number | null } | null)?.seq ?? 0;
    const lowerSeq = Math.max(prevMsgSeq, prevTriggerSeq);

    const candidates = this.db.prepare(
      `select content from agent_messages
        where thread_id = ? and role = 'user' and source = 'voice'
          and seq > ? and seq <= ?`
    ).all(threadId, lowerSeq, upperSeq) as Array<{ content: string }>;
    for (const row of candidates) {
      try {
        const parsed = JSON.parse(row.content) as { type?: string; voiceHandoff?: { callId?: string } };
        if (parsed.type === "text" && parsed.voiceHandoff?.callId === callId) {
          return true;
        }
      } catch { /* ignore */ }
    }
    return false;
  }

  /** The newest `limit` rows before `beforeSeq`, newest first; none below
   *  `fromSeq` (a side chat's transcript starts at its first own row). */
  getMessagesPage(
    threadId: string,
    opts: { limit?: number; beforeSeq?: number; fromSeq?: number } = {}
  ): AgentMessage[] {
    const limit = opts.limit ?? 100;
    const rows = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
         from agent_messages m
         left join agent_wakes w on w.id = m.wake_id
         where m.thread_id = ? and m.seq < ? and m.seq >= ?
         order by m.seq desc, m.created_at desc, m.id desc limit ?`
    ).all(threadId, opts.beforeSeq ?? Number.MAX_SAFE_INTEGER, opts.fromSeq ?? Number.MIN_SAFE_INTEGER, limit) as RawMessage[];
    return rows.map(toMessage);
  }

  /** Latest transcript row excluding non-turn system notices (`model-switch`,
   *  `acp-compaction`), used to decide whether a failed wake is still the
   *  conversation's last turn event. */
  getLastTurnMessage(threadId: string): AgentMessage | null {
    const row = this.db.prepare(
      `select ${MESSAGE_COLUMNS}
         from agent_messages m
         left join agent_wakes w on w.id = m.wake_id
         where m.thread_id = ?
           and not (m.role = 'system' and m.source in ('model-switch', 'acp-compaction'))
         order by m.seq desc, m.created_at desc, m.id desc
         limit 1`
    ).get(threadId) as RawMessage | undefined;
    return row ? toMessage(row) : null;
  }

  /** Highest active message seq already handed to memory extraction by an
   *  external ACP CLI compaction notice in `threadId`, or 0 when none exists. */
  getLatestAcpCompactionExtractedSeq(threadId: string): number {
    const row = this.db.prepare(
      `select coalesce(max(cast(json_extract(content, '$.metadata.acpCompaction.extractedThroughSeq') as integer)), 0) as seq
         from agent_messages indexed by idx_agent_messages_acp_compaction
        where thread_id = ? and source = 'acp-compaction'`
    ).get(threadId) as { seq: number | null } | undefined;
    return typeof row?.seq === "number" && Number.isFinite(row.seq) && row.seq > 0 ? Math.floor(row.seq) : 0;
  }

  /** A side chat's first own row (its boundary), after the conversation it
   *  was forked from; null for any other thread. */
  sideChatStartSeq(threadId: string): number | null {
    const r = this.db.prepare(
      `select min(seq) as seq from agent_messages where thread_id = ? and source = 'side-chat-boundary'`
    ).get(threadId) as { seq: number | null } | undefined;
    return r?.seq ?? null;
  }

  /** UI timeline recovery path: returns full history messages newer than
   *  `seq`, including messages that are no longer active in the LLM prompt. */
  getMessagesSince(threadId: string, seq: number): AgentMessage[] {
    const rows = this.db
      .prepare(
        `select ${MESSAGE_COLUMNS}
       from agent_messages m
       left join agent_wakes w on w.id = m.wake_id
       where m.thread_id = ? and m.seq > ?
       order by m.seq asc, m.created_at asc, m.id asc`
      )
      .all(threadId, seq) as RawMessage[];
    return rows.map(toMessage);
  }

  createWake(input: {
    threadId: string;
    reason: AgentWakeReason;
    triggerMessageId: string | null;
    metadata?: AgentWakeMetadata | null;
  }): AgentWake {
    return this.wakes.createWake(input);
  }

  getWakeById(id: string): AgentWake | null {
    return this.wakes.getWakeById(id);
  }

  getRunningWakeForThread(threadId: string): AgentWake | null {
    return this.wakes.getRunningWakeForThread(threadId);
  }

  /** The thread's newest wake — the one created last — whatever its status. */
  getLatestWakeForThread(threadId: string): AgentWake | null {
    return this.wakes.getLatestWakeForThread(threadId);
  }

  getLatestWakesForThreads(threadIds: readonly string[]): Map<string, AgentWake> {
    return this.wakes.getLatestWakesForThreads(threadIds);
  }

  /** All running wakes joined with their thread's scope. Powers
   *  GET /api/agents/active-wakes so clients can rebuild live-activity
   *  state at boot and after SSE reconnects. */
  listRunningWakesWithScope(): ActiveWakeDto[] {
    return this.wakes.listRunningWakesWithScope();
  }

  recoverInterruptedWakes(errorMessage: string, canRecoverThread: (thread: AgentThread) => boolean = () => true): number {
    return recoverInterruptedWakes(this.db, this, errorMessage, canRecoverThread);
  }

  requestWakeCancellation(wakeId: string): void {
    this.wakes.requestWakeCancellation(wakeId);
  }

  updateWakeStepCount(wakeId: string, stepCount: number): void {
    this.wakes.updateWakeStepCount(wakeId, stepCount);
  }

  updateWakeTokenUsage(
    wakeId: string,
    inputTokens: number | null,
    maxInputTokens: number | null
  ): void {
    this.wakes.updateWakeTokenUsage(wakeId, inputTokens, maxInputTokens);
  }

  finishWake(wakeId: string, status: AgentWakeStatus, errorMessage: string | null = null): void {
    this.wakes.finishWake(wakeId, status, errorMessage);
  }

  enqueueMailboxMessage(input: {
    threadId: string;
    role: AgentRole;
    source: AgentMessageSource;
    content: AgentMessageContent;
    sourceThreadId?: string | null;
    triggerTurn?: boolean;
  }): AgentMailboxItem {
    return this.mailbox.enqueueMailboxMessage(input);
  }

  getMailboxItemById(id: string): AgentMailboxItem | null {
    return this.mailbox.getMailboxItemById(id);
  }

  /** Distinct sources of the thread's undelivered mailbox messages that start
   *  a turn. */
  queuedMailboxSources(threadId: string): AgentMessageSource[] {
    return this.mailbox.queuedMailboxSources(threadId);
  }

  listThreadIdsWithQueuedMailboxMessages(): string[] {
    return this.mailbox.listThreadIdsWithQueuedMailboxMessages();
  }

  listThreadIdsWithPassiveMailboxSource(source: AgentMessageSource): string[] {
    return this.mailbox.listThreadIdsWithPassiveMailboxSource(source);
  }

  listMailboxMessagesDeliveredToWake(wakeId: string): AgentMailboxItem[] {
    return this.mailbox.listMailboxMessagesDeliveredToWake(wakeId);
  }

  /** `metadataFor` adds to a text message's metadata as it is written. */
  drainMailboxToMessages(
    threadId: string,
    wakeId: string,
    limit = 50,
    metadataFor?: (item: AgentMailboxItem) => Record<string, unknown> | null
  ): AgentMessage[] {
    return this.mailbox.drainMailboxToMessages(threadId, wakeId, limit, metadataFor);
  }

  /** Moves queued non-waking (`trigger_turn = 0`) mailbox notes of one source
   *  into the thread's transcript when the thread rests, without starting a wake. */
  drainPassiveMailboxToMessages(
    threadId: string,
    source: AgentMessageSource,
    limit = 500
  ): AgentMessage[] {
    return this.mailbox.drainPassiveMailboxToMessages(threadId, source, limit);
  }

  getContextUsage(threadId: string, budgetTokens: number): AgentContextUsage {
    return this.wakes.getContextUsage(threadId, budgetTokens);
  }
}

/** Older messages a compression summary says should survive; none for a row
 *  that cannot be read as a summary. */
function retainedFromSummaryRow(
  row: RawCompressionSummaryCursor | null
): Array<{ id: string; truncatedText?: string }> {
  if (!row) return [];
  try {
    const content = JSON.parse(row.content) as AgentMessageContent;
    if (content.type !== "summary" || !Array.isArray(content.retained)) return [];
    return content.retained.filter(
      (entry): entry is { id: string; truncatedText?: string } =>
        Boolean(entry) && typeof entry.id === "string"
    );
  } catch {
    return [];
  }
}

/** A copied summary's kept turns, pointing at their copies; a kept turn that
 *  was not copied (not in the window, as another thread's never is) goes. */
function withCopiedRetained(content: string, copies: ReadonlyMap<string, string>): string {
  const parsed = JSON.parse(content) as AgentMessageContent;
  if (parsed.type !== "summary" || !Array.isArray(parsed.retained)) return content;
  const retained = parsed.retained.flatMap((entry) => {
    const id = entry && typeof entry.id === "string" ? copies.get(entry.id) : undefined;
    return id ? [{ ...entry, id }] : [];
  });
  const { lastCompletedTurnSeq: _parentSeq, wakeId: _parentWakeId, ...rest } = parsed;
  return JSON.stringify({ ...rest, retained });
}

/** Whether a row is a reply that ended its turn: the model's, with no tool
 *  call (its results would come next) and not words its turn went on after
 *  (endTurn false: a Codex commentary reply, a cut reply gone on with). */
export function endsItsTurn(message: AgentMessage): boolean {
  const content = message.content;
  return message.role === "assistant" && content.type === "assistant" && !content.toolCalls?.length && content.endTurn !== false;
}

export interface CurrentTurnBoundaryOptions {
  triggerMessageId?: string | null;
  minPendingSeq?: number | null;
  minPendingSupersededAfterSeq?: number | null;
  activeWakeIds?: readonly string[] | null;
}

/** Returns the index of the first message belonging to the current unaddressed
 *  turn in an ordered active transcript. Both completed assistant replies
 *  (`endsItsTurn`) and compaction summaries (`content.type === "summary"`) close
 *  prior turns, while active in-wake compactions extend back to the first
 *  unanswered non-runtime message after `summary.lastCompletedTurnSeq`. */
export function findCurrentTurnStartIndex(
  messages: readonly AgentMessage[],
  opts: CurrentTurnBoundaryOptions = {},
  isRuntimeMessage: (msg: AgentMessage) => boolean = (msg) => msg.source === "runtime-context"
): number {
  let lastTurnBoundaryIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (endsItsTurn(msg) || msg.content.type === "summary") {
      lastTurnBoundaryIdx = i;
      break;
    }
  }
  let currentTurnStartIndex = lastTurnBoundaryIdx === -1 ? 0 : lastTurnBoundaryIdx + 1;
  const boundaryMsg = lastTurnBoundaryIdx !== -1 ? messages[lastTurnBoundaryIdx]! : null;
  const boundaryContent = boundaryMsg?.content ?? null;
  const isSummaryBoundary = boundaryContent?.type === "summary";
  const sameWakeCompaction =
    isSummaryBoundary &&
    typeof boundaryContent.wakeId === "string" &&
    Boolean(opts.activeWakeIds?.includes(boundaryContent.wakeId));
  const triggerIdx = opts.triggerMessageId
    ? messages.findIndex((msg) => msg.id === opts.triggerMessageId)
    : -1;
  const triggerBeforeBoundary = triggerIdx !== -1 && triggerIdx < currentTurnStartIndex;
  if (triggerBeforeBoundary) {
    currentTurnStartIndex = triggerIdx;
  }
  if (typeof opts.minPendingSeq === "number") {
    const pendingIdx = messages.findIndex((msg) => msg.seq >= opts.minPendingSeq!);
    const boundaryClosesPending =
      boundaryMsg !== null &&
      ((isSummaryBoundary && !sameWakeCompaction && !triggerBeforeBoundary) ||
        (typeof opts.minPendingSupersededAfterSeq === "number" &&
          (isSummaryBoundary
            ? typeof boundaryContent.lastCompletedTurnSeq === "number" &&
              Number.isFinite(boundaryContent.lastCompletedTurnSeq) &&
              boundaryContent.lastCompletedTurnSeq > opts.minPendingSupersededAfterSeq
            : boundaryMsg.seq > opts.minPendingSupersededAfterSeq)));
    if (pendingIdx !== -1 && pendingIdx < currentTurnStartIndex && !boundaryClosesPending) {
      currentTurnStartIndex = pendingIdx;
    }
  }
  if (
    isSummaryBoundary &&
    (currentTurnStartIndex < lastTurnBoundaryIdx || sameWakeCompaction) &&
    typeof boundaryContent.lastCompletedTurnSeq === "number" &&
    Number.isFinite(boundaryContent.lastCompletedTurnSeq)
  ) {
    const boundarySeq = boundaryContent.lastCompletedTurnSeq;
    const firstUnansweredIdx = messages.findIndex(
      (msg, idx) => idx < lastTurnBoundaryIdx && !isRuntimeMessage(msg) && msg.seq > boundarySeq
    );
    if (firstUnansweredIdx !== -1 && firstUnansweredIdx < currentTurnStartIndex) {
      currentTurnStartIndex = firstUnansweredIdx;
    }
  }
  return currentTurnStartIndex;
}
