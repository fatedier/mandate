import type { Database } from "bun:sqlite";
import type {
  AgentMessage,
  AgentMessageSource,
  AgentRole
} from "./agent-store.js";
import { fillHistoryWords, historyWordsReady } from "./history-words.js";
import {
  advanceHistoryBackfillMark,
  forgetIndexedMessage,
  indexAgentHistoryMessage,
  isHistoryIndexComplete,
  markHistoryIndexIncomplete,
  RAW_MESSAGE_COLUMNS,
  rawRowToMessage,
  runHistoryBackfill,
  runHistoryBackfillAsync,
  SEARCHED_SCOPES,
  threadScopeRow,
  type RawMessageRow,
  type ThreadScopeRow
} from "./history-index.js";
import {
  boundedInt,
  capSearchResults,
  historyError,
  makeSnippet,
  normalizeIso,
  readableMessageSqlFilter,
  resolveRequestedProjectId,
  resolveTimeRange,
  runSearchReads,
  scoreThreads,
  serializeReadMessage,
  threadMetaOf,
  withProjectLifetimeSince,
  type ChatHistoryReadMessage,
  type ChatHistoryRecord,
  type ChatHistoryThread,
  type ChatHistoryThreadMeta,
  type ChatHistoryTimeRangeInput,
  type RecordReadQuery,
  type ResolvedChatHistoryTimeRange,
  type SearchEntryRow,
  type SearchFound,
  type SearchReads,
  type SearchRowQuery
} from "./history-query.js";
import { logError } from "../../platform/logger.js";
import { normalizeNullableString } from "../../platform/text/sql-text.js";
import type { SqlValue } from "../../platform/db/sql-value.js";
import { parseJsonStringArray } from "../../platform/json.js";
import { runSearchReadsAway } from "./history-search-away.js";

export {
  advanceHistoryBackfillMark,
  forgetIndexedMessage,
  indexAgentHistoryMessage,
  markHistoryIndexIncomplete,
  runSearchReads,
  scoreThreads
};
export type { RecordReadQuery, SearchFound, SearchReads };

interface ChatHistorySearchInput {
  callerThreadId: string;
  projectId?: string | null;
  query: string;
  workerId?: string | null;
  threadId?: string | null;
  timeRange?: ChatHistoryTimeRangeInput;
  includeArchived?: boolean;
  includeOwnThread?: boolean;
  limit?: number;
  snippetsPerThread?: number;
}

interface ChatHistorySearchResult {
  /** The project searched; null when none was named. */
  project: { id: string; name: string } | null;
  timeRange: ResolvedChatHistoryTimeRange;
  includeArchived: boolean;
  threads: ChatHistoryThread[];
  records: ChatHistoryRecord[];
  /** Why the chats were not searched, when they were not. */
  chatsNotSearched?: string;
  caps: { maxPayloadChars: number; truncated: boolean };
}

interface ChatHistoryReadInput {
  callerThreadId: string;
  /** The thread and seq of a search hit. */
  threadId: string;
  seq: number;
  limitBefore?: number;
  limitAfter?: number;
  includeTools?: boolean;
  maxCharsPerMessage?: number;
}

interface ChatHistoryReadResult {
  thread: ChatHistoryThreadMeta;
  messages: ChatHistoryReadMessage[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  caps: { maxCharsPerMessage: number; truncated: boolean };
}

const SEARCH_LIMIT_DEFAULT = 5;
const SEARCH_LIMIT_MAX = 10;
const SNIPPETS_PER_THREAD_DEFAULT = 2;
const SNIPPETS_PER_THREAD_MAX = 5;
const SEARCH_PAYLOAD_CHAR_CAP = 32_000;
const READ_LIMIT_BEFORE_DEFAULT = 5;
const READ_LIMIT_AFTER_DEFAULT = 5;
const READ_LIMIT_MAX = 20;
const READ_MESSAGE_CHAR_DEFAULT = 2_000;
const READ_MESSAGE_CHAR_MAX = 4_000;

export class AgentHistoryStore {
  constructor(private db: Database) {}

  backfill(): number {
    return runHistoryBackfill(this.db);
  }

  search(input: ChatHistorySearchInput): ChatHistorySearchResult {
    const plan = this.planSearch(input);
    return this.finishSearch(plan, runSearchReads(this.db, plan.reads));
  }

  /** search, with its reads in a worker of their own (a read-only
   *  connection), so a search that reads thousands of rows does not hold
   *  the server's thread; the checks before and the writes after stay here.
   *  A worker that fails leaves the reads to this thread. */
  async searchAway(input: ChatHistorySearchInput): Promise<ChatHistorySearchResult> {
    if (!isHistoryIndexComplete(this.db)) {
      await runHistoryBackfillAsync(this.db);
    }
    const plan = this.planSearch(input, { skipBackfill: true });
    let found: SearchFound;
    try {
      found = await runSearchReadsAway(this.db.filename, plan.reads);
    } catch (error) {
      logError("history-search", error, "searching in a worker failed; searching on the server's thread");
      found = runSearchReads(this.db, plan.reads);
    }
    return this.finishSearch(plan, found);
  }

  /** What a search may read, checked, and what it reads. */
  private planSearch(input: ChatHistorySearchInput, opts: { skipBackfill?: boolean } = {}) {
    // Looking for misses is a pass over every message: only until a backfill
    // has found none, and again after a message's indexing failed.
    if (!opts.skipBackfill && !isHistoryIndexComplete(this.db)) this.backfill();
    // Until a pass over the words index has ended (just deployed, started
    // up, a new ICU), a search takes one bounded step of it, never a reset;
    // it finds by text until then.
    if (!historyWordsReady(this.db)) {
      try {
        fillHistoryWords(this.db, { reset: false });
      } catch (e) {
        logError("history-words", e, "filling the words index failed");
      }
    }
    const caller = this.resolveCaller(input.callerThreadId);
    const workerId = normalizeNullableString(input.workerId);
    // A manager naming a worker and no project searches that worker's project.
    const requested = resolveRequestedProjectId(caller, input.projectId);
    const projectId = requested === null && workerId ? this.projectOfWorker(workerId) : requested;
    const project = projectId === null ? null : this.getProject(projectId, Boolean(input.includeArchived));
    if (projectId !== null && !project) throw historyError("project_not_found", "project not found or archived");

    const timeRange = withProjectLifetimeSince(resolveTimeRange(input.timeRange), project?.createdAt ?? null);
    const threadId = normalizeNullableString(input.threadId);
    const workerArchived = workerId && projectId !== null ? this.assertWorkerInScope(workerId, projectId) : false;
    // Only a manager or the personal agent may name a thread outside the
    // projects; a worker's project scope can never reach one.
    if (threadId) {
      this.assertThreadInScope(
        threadId,
        projectId,
        Boolean(input.includeArchived),
        caller.scope === "manager"
      );
    }
    this.assertCallerAllowedProject(caller, projectId);

    const query = input.query.trim();
    if (query.length < 2) throw historyError("invalid_query", "query must be at least 2 characters");
    const limit = boundedInt(input.limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX);
    const snippetsPerThread = boundedInt(
      input.snippetsPerThread,
      SNIPPETS_PER_THREAD_DEFAULT,
      SNIPPETS_PER_THREAD_MAX
    );
    const includeArchived = Boolean(input.includeArchived);
    // Excluding the current thread assumes it is already in the caller's
    // context. That holds for a worker. It does not hold for a manager or the
    // personal agent: their thread is long-lived and compressed many times, and
    // reaching what fell out of its context is the whole point of this
    // search, so it is never excluded.
    const excludedThreads = input.includeOwnThread || caller.scope === "manager"
      ? new Set<string>()
      : new Set<string>([caller.threadId]);

    // Workers' task records: their own lane, of any age unless the caller
    // bounds it (a time preset is for chats), never narrowed to one thread.
    // A worker's own record only with its own thread.
    const records: RecordReadQuery | null = threadId ? null : {
      query,
      projectId,
      workerId,
      includeArchived,
      excludeWorkerId: caller.scope === "worker" && !input.includeOwnThread ? caller.workerId : null,
      since: normalizeIso(input.timeRange?.since, "since"),
      until: normalizeIso(input.timeRange?.until, "until")
    };

    const rowBudget = Math.max(limit * snippetsPerThread * 3, 25);
    const rowQuery = {
      query,
      workerId,
      threadId,
      timeRange,
      includeArchived,
      excludedThreads,
      limit: rowBudget
    };
    // One ranked query per place, each with its own full row budget. A single
    // query spanning a project and the threads outside the projects lets
    // whichever ranks higher consume the whole window: a manager's thread is
    // far longer than any worker thread, so it can fill every row and still
    // collapse to a single result, starving the requested project's own
    // worker threads out of the answer. The two places share no thread, so
    // concatenating them needs no dedup, and groupSearchRows groups, scores
    // and slices the union exactly as it does for one query.
    // An until before the time preset's start leaves no chats to search.
    const chatsOutOfRange = Boolean(timeRange.since && timeRange.until && timeRange.since > timeRange.until);
    // Why no chats came back when the search could not look: said, so an
    // empty result does not read as "nothing was said".
    const chatsNotSearched = chatsOutOfRange
      ? "The until is before this time range's start, so no chats were searched: for older chats, pass preset \"projectLifetime\" or \"all\"."
      : workerArchived && !includeArchived
        ? "This worker is archived: its chats are searched with includeArchived: true."
        : null;
    const rows: SearchRowQuery[] = chatsOutOfRange ? [] : [{ ...rowQuery, projectId }];
    // Only a manager or the personal agent reaches the threads outside the
    // projects; a worker's search keeps to its project. Narrowing to a worker
    // leaves them out by definition, and a search that named no project
    // already reads them above.
    if (!chatsOutOfRange && caller.scope === "manager" && !workerId && projectId !== null) {
      rows.push({ ...rowQuery, projectId: null });
    }
    return {
      input, caller, project, projectId, workerId, threadId, timeRange, includeArchived, query, limit, snippetsPerThread, chatsNotSearched,
      reads: { records, rows } satisfies SearchReads
    };
  }

  /** The rows whose thread a search made now would still find. The reads may
   *  have run on another connection, before a thread, its worker or its
   *  project was archived or deleted here; those rows drop out rather than
   *  fail the whole search. */
  private stillListed(rows: SearchEntryRow[], includeArchived: boolean): SearchEntryRow[] {
    const listed = new Map<string, boolean>();
    return rows.filter((row) => {
      let keep = listed.get(row.thread_id);
      if (keep === undefined) {
        const scope = this.threadScope(row.thread_id);
        keep = scope !== null
          && (includeArchived || !(scope.thread_archived_at || scope.worker_archived_at || scope.project_archived_at));
        listed.set(row.thread_id, keep);
      }
      return keep;
    });
  }

  /** The task records a search made now would still return: the same
   *  question as stillListed asks of chat rows. A record goes with its
   *  worker, and its project may have been archived since the read. */
  private recordsStillListed(records: ChatHistoryRecord[], includeArchived: boolean): ChatHistoryRecord[] {
    if (records.length === 0) return records;
    const listed = new Set((this.db.prepare(`
      select r.id from worker_records r join projects p on p.id = r.project_id
      where r.id in (${records.map(() => "?").join(", ")})${includeArchived ? "" : " and p.archived_at is null"}
    `).all(...records.map((r) => r.id)) as Array<{ id: string }>).map((r) => r.id));
    return records.filter((r) => listed.has(r.id));
  }

  private finishSearch(plan: ReturnType<AgentHistoryStore["planSearch"]>, found: SearchFound): ChatHistorySearchResult {
    const { caller, project, projectId, timeRange, includeArchived, limit, snippetsPerThread, chatsNotSearched } = plan;
    // One read of the threads, workers and projects the answer names.
    const { records, capped } = this.db.transaction(() => {
      const records = this.recordsStillListed(found.records, includeArchived);
      const grouped = this.groupSearchRows(this.stillListed(found.rows, includeArchived), {
        projectId,
        includeArchived,
        snippetsPerThread,
        limit,
        // The row filter has already pinned every row to a place the caller
        // may see, so this is the second of two layers rather than the only one.
        allowOutsideProjects: caller.scope === "manager"
      });
      // The records come first; the chats fill what is left of the payload.
      return { records, capped: capSearchResults(grouped, SEARCH_PAYLOAD_CHAR_CAP - JSON.stringify(records).length) };
    })();
    return {
      project: project ? { id: project.id, name: project.name } : null,
      timeRange,
      includeArchived,
      threads: capped.results,
      records,
      ...(chatsNotSearched ? { chatsNotSearched } : {}),
      caps: { maxPayloadChars: SEARCH_PAYLOAD_CHAR_CAP, truncated: capped.truncated }
    };
  }

  /** The window around one message of a thread the caller could have found
   *  by search: a worker its own project's worker threads, a manager or the
   *  personal agent any thread that is searched. A thread named this way is
   *  read even when archived. */
  read(input: ChatHistoryReadInput): ChatHistoryReadResult {
    const caller = this.resolveCaller(input.callerThreadId);
    const threadId = normalizeNullableString(input.threadId);
    if (!threadId) throw historyError("thread_not_found", "thread not found");
    const row = this.threadScope(threadId);
    if (!row || !SEARCHED_SCOPES.has(row.scope)) throw historyError("thread_not_found", "thread not found");
    if (caller.scope === "worker" && (row.scope !== "worker" || row.project_id !== caller.projectId)) {
      throw historyError("thread_out_of_scope", "workers can only read their own project's worker threads");
    }
    const thread = threadMetaOf(row);
    const seq = Number(input.seq);
    if (!Number.isInteger(seq) || !this.hasIndexedMessage(threadId, seq)) {
      throw historyError("message_not_found", `no indexed message ${input.seq} in that thread`);
    }
    const limitBefore = boundedInt(input.limitBefore, READ_LIMIT_BEFORE_DEFAULT, READ_LIMIT_MAX);
    const limitAfter = boundedInt(input.limitAfter, READ_LIMIT_AFTER_DEFAULT, READ_LIMIT_MAX);
    const maxChars = boundedInt(input.maxCharsPerMessage, READ_MESSAGE_CHAR_DEFAULT, READ_MESSAGE_CHAR_MAX);
    const includeTools = Boolean(input.includeTools);
    const rows = this.readWindow(threadId, seq, limitBefore, limitAfter, includeTools);
    const messages = rows
      .map((message) => serializeReadMessage(message, { includeTools, maxChars }))
      .filter((message): message is ChatHistoryReadMessage => Boolean(message));
    const firstSeq = rows[0]?.seq ?? seq;
    const lastSeq = rows[rows.length - 1]?.seq ?? seq;
    return {
      thread,
      messages,
      hasMoreBefore: this.hasReadableMessage("before", threadId, firstSeq, includeTools),
      hasMoreAfter: this.hasReadableMessage("after", threadId, lastSeq, includeTools),
      caps: { maxCharsPerMessage: maxChars, truncated: messages.some((message) => message.content.truncated) }
    };
  }

  private resolveCaller(threadId: string) {
    const threadRow = (sql: string, id: string) => this.db.prepare(sql).get(id) as {
      id: string;
      scope: string;
      scope_id: string | null;
      archived_at: string | null;
    } | null | undefined;
    const caller = threadRow(`
      select id, scope, scope_id, archived_at
      from agent_threads
      where id = ?
    `, threadId);
    if (!caller) throw historyError("caller_thread_not_found", "caller thread not found");
    // A subagent searches as the thread that started it (a worker's subagent
    // within the worker's project), under its own id: its own thread is the
    // one left out. A subagent never starts another.
    const thread = caller.scope !== "subagent" ? caller : threadRow(`
      select t.id, t.scope, t.scope_id, t.archived_at
      from background_tasks bt
      join agent_threads t on t.id = bt.parent_thread_id
      where bt.child_thread_id = ? and t.scope != 'subagent'
    `, caller.id);
    if (!thread) throw historyError("caller_thread_not_found", "caller thread not found");
    if (thread.scope === "worker") {
      const worker = this.db.prepare(`
        select wk.id, wk.project_id, wk.archived_at, p.archived_at as project_archived_at
        from workers wk
        join projects p on p.id = wk.project_id
        where wk.id = ?
      `).get(thread.scope_id) as {
        id: string;
        project_id: string;
        archived_at: string | null;
        project_archived_at: string | null;
      } | undefined;
      if (!worker) throw historyError("worker_not_found", "caller worker not found");
      return {
        threadId: caller.id,
        scope: "worker" as const,
        workerId: worker.id,
        projectId: worker.project_id
      };
    }
    return {
      threadId: caller.id,
      scope: "manager" as const,
      workerId: null,
      projectId: null
    };
  }

  private assertCallerAllowedProject(
    caller: ReturnType<AgentHistoryStore["resolveCaller"]>,
    projectId: string | null
  ): void {
    if (caller.scope === "worker" && caller.projectId !== projectId) {
      throw historyError("project_out_of_scope", "workers can only search their own project");
    }
  }

  private getProject(projectId: string, includeArchived: boolean): { id: string; name: string; createdAt: string } | null {
    const row = this.db.prepare(`
      select id, name, created_at, archived_at
      from projects
      where id = ?
    `).get(projectId) as { id: string; name: string; created_at: string; archived_at: string | null } | undefined;
    if (!row) return null;
    if (!includeArchived && row.archived_at) return null;
    return { id: row.id, name: row.name, createdAt: row.created_at };
  }

  /** A worker named as a filter must exist and belong to the project
   *  searched; whether it is archived. An archived one is no error: its
   *  record still answers, and its chats are left out unless
   *  includeArchived, as every archived thread's are (chatsNotSearched). */
  private assertWorkerInScope(workerId: string, projectId: string): boolean {
    const row = this.db.prepare(`
      select id, project_id, archived_at
      from workers
      where id = ?
    `).get(workerId) as { id: string; project_id: string; archived_at: string | null } | undefined;
    if (!row) throw historyError("worker_not_found", "worker not found");
    if (row.project_id !== projectId) throw historyError("worker_out_of_scope", "worker is outside project scope");
    return Boolean(row.archived_at);
  }

  private projectOfWorker(workerId: string): string {
    const row = this.db.prepare("select project_id from workers where id = ?").get(workerId) as { project_id: string } | undefined;
    if (!row) throw historyError("worker_not_found", "worker not found");
    return row.project_id;
  }

  /** A thread a search in `projectId` (null: outside the projects) may
   *  return, as the answer names it. */
  private assertThreadInScope(
    threadId: string,
    projectId: string | null,
    includeArchived: boolean,
    allowOutsideProjects = false
  ): ChatHistoryThreadMeta {
    const row = this.threadScope(threadId);
    if (!row || !SEARCHED_SCOPES.has(row.scope)) throw historyError("thread_not_found", "thread not found");
    if (row.scope !== "worker") {
      // A manager's or the personal agent's thread is in no project: only a
      // manager or the personal agent reaches it, and only the thread itself
      // can be archived. (A worker's search always names its project.)
      if (!allowOutsideProjects) {
        throw historyError("thread_out_of_scope", "thread is outside project scope");
      }
      if (!includeArchived && row.thread_archived_at) {
        throw historyError("archived_not_included", "thread or owner is archived");
      }
      return threadMetaOf(row);
    }
    if (row.project_id !== projectId || !row.worker_id || !row.worker_name) {
      throw historyError("thread_out_of_scope", "thread is outside project scope");
    }
    if (!includeArchived && (row.thread_archived_at || row.worker_archived_at || row.project_archived_at)) {
      throw historyError("archived_not_included", "thread or owner is archived");
    }
    return threadMetaOf(row);
  }

  private threadScope(threadId: string): ThreadScopeRow | null {
    return threadScopeRow(this.db, threadId);
  }

  /** Each thread's rows as one result, scored against the others. */
  private groupSearchRows(
    rows: SearchEntryRow[],
    opts: {
      projectId: string | null;
      includeArchived: boolean;
      limit: number;
      snippetsPerThread: number;
      allowOutsideProjects: boolean;
    }
  ): ChatHistoryThread[] {
    const groups = new Map<string, SearchEntryRow[]>();
    for (const row of rows) groups.set(row.thread_id, [...(groups.get(row.thread_id) ?? []), row]);
    // Scored against each other, so every group's signals must be in hand
    // before any score exists.
    const scores = scoreThreads([...groups].map(([id, entries]) => ({ id, entries })));
    const results: ChatHistoryThread[] = [];
    for (const [threadId, entries] of groups) {
      // A row from the threads outside the projects is admitted with them;
      // a project's row only in its own project.
      const outside = this.threadScope(threadId)?.scope !== "worker";
      const meta = this.assertThreadInScope(threadId, outside ? null : opts.projectId, opts.includeArchived, opts.allowOutsideProjects);
      const hits = entries
        .slice()
        .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || b.message_created_at.localeCompare(a.message_created_at))
        .slice(0, opts.snippetsPerThread)
        .map((entry) => ({
          messageId: entry.message_id,
          seq: entry.seq,
          role: entry.role as AgentRole,
          source: entry.source as AgentMessageSource,
          createdAt: entry.message_created_at,
          snippet: makeSnippet(entry.content_text),
          redactions: parseJsonStringArray(entry.redaction_flags_json)
        }));
      results.push({ ...meta, score: scores.get(threadId) ?? 0, hitCount: entries.length, hits });
    }
    return results
      .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, opts.limit);
  }

  private hasIndexedMessage(threadId: string, seq: number): boolean {
    return Boolean(this.db.prepare(`
      select 1 from agent_message_search_entries where thread_id = ? and seq = ? limit 1
    `).get(threadId, seq));
  }

  private readWindow(threadId: string, seq: number, limitBefore: number, limitAfter: number, includeTools: boolean): AgentMessage[] {
    const beforeRows = this.readMessageRows(threadId, `m.seq < ?`, [seq], limitBefore, "desc", includeTools).reverse();
    const centerRows = this.readMessageRows(threadId, `m.seq = ?`, [seq], 1, "asc", includeTools);
    const afterRows = this.readMessageRows(threadId, `m.seq > ?`, [seq], limitAfter, "asc", includeTools);
    return [...beforeRows, ...centerRows, ...afterRows].map(rawRowToMessage);
  }

  private readMessageRows(
    threadId: string,
    seqPredicate: string,
    seqParams: SqlValue[],
    limit: number,
    order: "asc" | "desc",
    includeTools: boolean
  ): RawMessageRow[] {
    return this.db.prepare(`
      select ${RAW_MESSAGE_COLUMNS}
      from agent_messages m
      where m.thread_id = ?
        and ${seqPredicate}
        ${readableMessageSqlFilter(includeTools)}
      order by m.seq ${order}, m.created_at ${order}, m.id ${order}
      limit ?
    `).all(threadId, ...seqParams, limit) as RawMessageRow[];
  }

  /** Whether the thread has a readable message before or after `seq`. */
  private hasReadableMessage(direction: "before" | "after", threadId: string, seq: number, includeTools: boolean): boolean {
    const seqOperator = direction === "before" ? "<" : ">";
    // From the window outward: the nearest row answers.
    const row = this.db.prepare(`
      select id
      from agent_messages m
      where m.thread_id = ? and m.seq ${seqOperator} ? ${readableMessageSqlFilter(includeTools)}
      order by m.seq ${direction === "before" ? "desc" : "asc"}
      limit 1
    `).get(threadId, seq) as { id: string } | undefined;
    return Boolean(row);
  }
}
