import type { Database } from "bun:sqlite";
import type {
  AgentMessage,
  AgentMessageContent,
  AgentMessageSource,
  AgentRole
} from "./agent-store.js";
import { redactForReader as redactText } from "./reader-redaction.js";
import { deleteWordsRow, writeWordsRow } from "./history-words.js";
import { isModelOnlySource } from "../../../shared/agent-message-types.js";
import { unwrapDeferredToolCall } from "../../../shared/deferred-tools.js";

export interface RawMessageRow {
  id: string;
  thread_id: string;
  seq: number;
  role: string;
  source: string;
  source_thread_id: string | null;
  wake_id: string | null;
  content: string;
  created_at: string;
}

/** The columns of a RawMessageRow, read from `agent_messages m`. */
export const RAW_MESSAGE_COLUMNS = `m.id, m.thread_id, m.seq, m.role, m.source, m.source_thread_id,
  m.wake_id, m.content, m.created_at`;

export interface ThreadScopeRow {
  thread_id: string;
  scope: string;
  scope_id: string | null;
  thread_title: string | null;
  thread_archived_at: string | null;
  thread_updated_at: string;
  worker_id: string | null;
  worker_name: string | null;
  worker_archived_at: string | null;
  project_id: string | null;
  project_name: string | null;
  project_archived_at: string | null;
}

/** The thread scopes the index holds: a subagent's thread is not indexed
 *  (what it was told and found are in its parent's). */
export const SEARCHED_SCOPES = new Set(["worker", "manager", "personal"]);

const BACKFILL_BATCH_SIZE = 100;
const BACKFILL_MAX_ROWS = 5_000;
const BACKFILL_ASYNC_TICK_MS = 25;

/** The databases whose every message this process knows to be indexed: a
 *  backfill ran to its end and no indexing failed since. */
const historyIndexComplete = new WeakSet<Database>();

/** How far a backfill that found none left had read: every message at or
 *  below this rowid was indexed or passed over then, and is not looked for
 *  again (each message is indexed as it is written; a backfill catches what
 *  a failed indexing left). Kept beside the words
 *  index's own state. */
const BACKFILL_CHECKED_KEY = "backfill_checked_rowid";
// The trigger that brings it down after a deletion names it too (history-schema.ts).

export function rawRowToMessage(row: RawMessageRow): AgentMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    seq: row.seq,
    role: row.role as AgentRole,
    source: row.source as AgentMessageSource,
    sourceThreadId: row.source_thread_id,
    wakeId: row.wake_id,
    wakeReason: null,
    content: JSON.parse(row.content) as AgentMessageContent,
    createdAt: row.created_at
  };
}

export function threadScopeRow(db: Database, threadId: string): ThreadScopeRow | null {
  const row = db.prepare(`
    select
      t.id as thread_id,
      t.scope,
      t.scope_id,
      t.title as thread_title,
      t.archived_at as thread_archived_at,
      t.updated_at as thread_updated_at,
      wk.id as worker_id,
      wk.name as worker_name,
      wk.archived_at as worker_archived_at,
      p.id as project_id,
      p.name as project_name,
      p.archived_at as project_archived_at
    from agent_threads t
    left join workers wk on wk.id = t.scope_id and t.scope = 'worker'
    left join projects p on p.id = wk.project_id
    where t.id = ?
  `).get(threadId) as ThreadScopeRow | undefined;
  return row ?? null;
}

/** Indexes `message` in its index, or not at all: a words write that
 *  failed after the entry was in left it out of words searches with nothing
 *  to repair it, where an entry not in at all is backfilled on the next search. */
export function indexAgentHistoryMessage(db: Database, message: AgentMessage): void {
  db.transaction(() => {
    const projection = projectMessageForHistory(db, message);
    if (!projection) {
      deleteIndexedMessage(db, message.id);
      markSkippedMessage(db, message.id);
      return;
    }
    unmarkSkippedMessage(db, message.id);
    upsertProjection(db, projection);
  }).immediate();
}

/** A message's indexing failed as it was written: the next search looks for
 *  misses again. */
export function markHistoryIndexIncomplete(db: Database): void {
  historyIndexComplete.delete(db);
}

export function isHistoryIndexComplete(db: Database): boolean {
  return historyIndexComplete.has(db);
}

/** Runs a bounded backfill pass and records process-local completeness when
 *  no unindexed messages remain. */
export function runHistoryBackfill(db: Database, maxRows = BACKFILL_MAX_ROWS): number {
  const { processed, complete } = backfillAgentHistoryIndex(db, maxRows);
  if (complete) historyIndexComplete.add(db);
  return processed;
}

/** Async, event-loop-friendly backfill for `searchAway()`: runs small batched
 *  chunks and yields between ticks so a post-restart catch-up never stalls HTTP/SSE. */
export async function runHistoryBackfillAsync(
  db: Database,
  opts: { maxRows?: number; tickBudgetMs?: number } = {}
): Promise<number> {
  const maxRows = opts.maxRows ?? BACKFILL_MAX_ROWS;
  const tickBudgetMs = opts.tickBudgetMs ?? BACKFILL_ASYNC_TICK_MS;
  let total = 0;
  while (total < maxRows && !historyIndexComplete.has(db)) {
    const started = Date.now();
    let tickDone = false;
    while (total < maxRows && !tickDone) {
      const { processed, complete, stoppedEarly } = backfillAgentHistoryIndex(
        db,
        Math.min(BACKFILL_BATCH_SIZE, maxRows - total)
      );
      total += processed;
      if (complete) {
        historyIndexComplete.add(db);
        return total;
      }
      if (stoppedEarly || processed === 0) return total;
      if (Date.now() - started >= tickBudgetMs) tickDone = true;
    }
    if (total < maxRows) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return total;
}

function indexSingleRowInTx(db: Database, message: AgentMessage): void {
  const projection = projectMessageForHistory(db, message);
  if (!projection) {
    deleteIndexedMessage(db, message.id);
    markSkippedMessage(db, message.id);
    return;
  }
  unmarkSkippedMessage(db, message.id);
  upsertProjection(db, projection);
}

/** Indexes unindexed messages after the last complete backfill's mark,
 *  newest first, in batched `.immediate()` transactions; complete when a batch
 *  found none left, and then the mark moves to where this one began. */
function backfillAgentHistoryIndex(
  db: Database,
  maxRows: number
): { processed: number; complete: boolean; stoppedEarly: boolean } {
  const mark = db.prepare("select value from agent_message_search_words_state where key = ?").get(BACKFILL_CHECKED_KEY) as { value: string } | null;
  const checked = Number(mark?.value ?? 0) || 0;
  // A message written while this runs is past it: looked for next time.
  const top = (db.prepare("select coalesce(max(rowid), 0) as top from agent_messages").get() as { top: number }).top;
  let processed = 0;
  while (processed < maxRows) {
    const rows = db.prepare(`
    select ${RAW_MESSAGE_COLUMNS}
    from agent_messages m
    left join agent_message_search_entries e on e.message_id = m.id
    left join agent_message_search_skipped s on s.message_id = m.id
    where m.rowid > ? and m.rowid <= ?
      and e.message_id is null
      and s.message_id is null
    order by m.rowid desc
    limit ?
  `).all(checked, top, Math.min(BACKFILL_BATCH_SIZE, maxRows - processed)) as RawMessageRow[];
    if (rows.length === 0) {
      db.prepare("insert into agent_message_search_words_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value")
        .run(BACKFILL_CHECKED_KEY, String(top));
      return { processed, complete: true, stoppedEarly: false };
    }
    try {
      db.transaction(() => {
        for (const row of rows) {
          indexSingleRowInTx(db, rawRowToMessage(row));
        }
      }).immediate();
    } catch (batchError) {
      if (isTransientSqliteError(batchError)) return { processed, complete: false, stoppedEarly: true };
      // Fall back row-by-row so a single malformed row is skipped without dropping valid siblings.
      for (const row of rows) {
        try {
          indexAgentHistoryMessage(db, rawRowToMessage(row));
        } catch (error) {
          if (isTransientSqliteError(error)) return { processed, complete: false, stoppedEarly: true };
          markSkippedMessage(db, row.id);
        }
      }
    }
    processed += rows.length;
  }
  return { processed, complete: false, stoppedEarly: false };
}

/** Moves the backfill's mark to the newest message while this process knows
 *  every message to be indexed (a backfill ran to its end, and each message
 *  since was indexed as it was written, none failing): the next backfill,
 *  the first search after a restart, then looks only at what came after.
 *  Run by the hourly retention pass. True when it moved. */
export function advanceHistoryBackfillMark(db: Database): boolean {
  if (!historyIndexComplete.has(db)) return false;
  const top = (db.prepare("select coalesce(max(rowid), 0) as top from agent_messages").get() as { top: number }).top;
  db.prepare("insert into agent_message_search_words_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value")
    .run(BACKFILL_CHECKED_KEY, String(top));
  return true;
}

/** A message deleted from its conversation: what search kept of it goes. */
export function forgetIndexedMessage(db: Database, messageId: string): void {
  deleteIndexedMessage(db, messageId);
  unmarkSkippedMessage(db, messageId);
}

/** SQLite failing for the database's state, not for the data written. */
function isTransientSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED|FULL|IOERR|NOMEM|READONLY|INTERRUPT|CANTOPEN|PROTOCOL)/.test(code);
}

function projectMessageForHistory(db: Database, message: AgentMessage): {
  id: string;
  messageId: string;
  threadId: string;
  seq: number;
  role: AgentRole;
  source: AgentMessageSource;
  contentText: string;
  toolNames: string[];
  redactions: string[];
  createdAt: string;
} | null {
  const scope = threadScopeRow(db, message.threadId);
  // Where a message is comes from its thread when a search reads it; here
  // only whether it is indexed: a worker's, a manager's and the personal
  // agent's are, a subagent's is not (SEARCHED_SCOPES).
  if (!scope || !SEARCHED_SCOPES.has(scope.scope)) return null;
  if (scope.scope === "worker" && (!scope.project_id || !scope.worker_id)) return null;

  const extracted = extractHistoryText(message);
  if (!extracted || !extracted.text.trim()) return null;
  const redacted = redactText(extracted.text);
  if (!redacted.text.trim()) return null;
  return {
    id: `hidx_${message.id}`,
    messageId: message.id,
    threadId: message.threadId,
    seq: message.seq,
    role: message.role,
    source: message.source,
    contentText: redacted.text,
    toolNames: extracted.toolNames,
    redactions: Array.from(new Set([...extracted.redactions, ...redacted.flags])),
    createdAt: message.createdAt
  };
}

function upsertProjection(
  db: Database,
  projection: NonNullable<ReturnType<typeof projectMessageForHistory>>
): void {
  const indexedAt = new Date().toISOString();
  db.prepare(`
      insert into agent_message_search_entries
        (id, message_id, thread_id, seq, role, source,
         content_text, tool_names_json, redaction_flags_json,
         message_created_at, indexed_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(message_id) do update set
        thread_id = excluded.thread_id,
        seq = excluded.seq,
        role = excluded.role,
        source = excluded.source,
        content_text = excluded.content_text,
        tool_names_json = excluded.tool_names_json,
        redaction_flags_json = excluded.redaction_flags_json,
        message_created_at = excluded.message_created_at,
        indexed_at = excluded.indexed_at
    `).run(
      projection.id,
      projection.messageId,
      projection.threadId,
      projection.seq,
      projection.role,
      projection.source,
      projection.contentText,
      JSON.stringify(projection.toolNames),
      JSON.stringify(projection.redactions),
      projection.createdAt,
      indexedAt
    );
  writeWordsRow(db, { id: projection.id, createdAt: projection.createdAt, contentText: projection.contentText, toolNames: projection.toolNames, indexedAt });
}

function deleteIndexedMessage(db: Database, messageId: string): void {
  const row = db.prepare(`
    select id
    from agent_message_search_entries
    where message_id = ?
  `).get(messageId) as { id: string } | undefined;
  if (!row) return;
  deleteWordsRow(db, row.id);
  db.prepare("delete from agent_message_search_entries where id = ?").run(row.id);
}

function markSkippedMessage(db: Database, messageId: string): void {
  db.prepare(`
    insert into agent_message_search_skipped (message_id, indexed_at)
    values (?, ?)
    on conflict(message_id) do update set indexed_at = excluded.indexed_at
  `).run(messageId, new Date().toISOString());
}

function unmarkSkippedMessage(db: Database, messageId: string): void {
  db.prepare("delete from agent_message_search_skipped where message_id = ?").run(messageId);
}

function extractHistoryText(message: AgentMessage): {
  text: string;
  toolNames: string[];
  redactions: string[];
} | null {
  if (message.role === "system" || isModelOnlySource(message.source)) {
    return null;
  }
  const content = message.content;
  switch (content.type) {
    case "text":
      return {
        text: content.text,
        toolNames: [],
        redactions: content.attachments?.length ? ["attachments_filtered"] : []
      };
    case "assistant":
      return {
        text: content.text ?? "",
        toolNames: (content.toolCalls ?? []).map((call) => unwrapDeferredToolCall(call).toolName),
        redactions: content.toolCalls?.length ? ["tool_args_filtered"] : []
      };
    case "summary":
      return {
        text: content.summary,
        toolNames: [],
        redactions: []
      };
    case "tool_result":
    case "wake_failure":
      return null;
  }
}
