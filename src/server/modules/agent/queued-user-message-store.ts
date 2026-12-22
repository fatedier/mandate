import type { Database } from "bun:sqlite";
import type {
  AgentMessageSource,
  RelayMarker,
  VoiceHandoffPart
} from "../../../shared/agent-message-types.js";
import type { Mention } from "../../../shared/mentions.js";
import type { PageQuote } from "../../../shared/page-quotes.js";
import type { AnsweredQuestion } from "../../../shared/questions.js";
import { logError } from "../../platform/logger.js";
import type { AgentMessageAttachment } from "./agent-store.js";
import type { QueuedUserMessage } from "./user-message-queue.js";

const SQL_IN_CHUNK = 400;

export interface PersistedQueuedUserMessage {
  threadId: string;
  message: QueuedUserMessage;
}

export interface PersistedUnwokenUserMessage {
  threadId: string;
  messageId: string;
  latestWakeId: string | null;
}

export interface QueuedUserMessageStore {
  loadAll(): PersistedQueuedUserMessage[];
  loadUnwoken(): PersistedUnwokenUserMessage[];
  enqueue(threadId: string, message: QueuedUserMessage): number;
  removeById(id: number): void;
  removeByIds(ids: readonly number[]): void;
  setUnwoken(threadId: string, messageId: string, latestWakeId: string | null): void;
  clearUnwoken(threadId: string): void;
  clearThread(threadId: string): void;
}

interface DbQueuedUserMessageRow {
  id: number;
  thread_id: string;
  client_request_id: string | null;
  payload_json: string;
  created_at: string;
}

interface DbUnwokenUserMessageRow {
  thread_id: string;
  message_id: string;
  latest_wake_id: string | null;
}

/** SQLite-backed persistence for user messages waiting behind running turns. */
export class SqliteQueuedUserMessageStore implements QueuedUserMessageStore {
  constructor(private readonly db: Database) {}

  loadAll(): PersistedQueuedUserMessage[] {
    const rows = this.db
      .prepare(
        `select id, thread_id, client_request_id, payload_json, created_at
           from agent_queued_user_messages
          order by id asc`
      )
      .all() as DbQueuedUserMessageRow[];
    const out: PersistedQueuedUserMessage[] = [];
    for (const row of rows) {
      if (
        typeof row.id !== "number" || !Number.isInteger(row.id)
        || typeof row.thread_id !== "string" || row.thread_id.length === 0
        || typeof row.payload_json !== "string"
        || typeof row.created_at !== "string"
      ) {
        logError("queued user message load", new Error(`invalid row metadata for id=${String(row.id)}`));
        continue;
      }
      const message = parsePersistedPayload(row);
      if (!message) continue;
      out.push({ threadId: row.thread_id, message });
    }
    return out;
  }

  loadUnwoken(): PersistedUnwokenUserMessage[] {
    const rows = this.db
      .prepare(
        `select thread_id, message_id, latest_wake_id
           from agent_unwoken_user_messages`
      )
      .all() as DbUnwokenUserMessageRow[];
    const out: PersistedUnwokenUserMessage[] = [];
    for (const row of rows) {
      if (
        typeof row.thread_id !== "string" || row.thread_id.length === 0
        || typeof row.message_id !== "string" || row.message_id.length === 0
      ) {
        continue;
      }
      out.push({
        threadId: row.thread_id,
        messageId: row.message_id,
        latestWakeId: typeof row.latest_wake_id === "string" && row.latest_wake_id.length > 0 ? row.latest_wake_id : null
      });
    }
    return out;
  }

  enqueue(threadId: string, message: QueuedUserMessage): number {
    // Strip transient rowId and sideChat (side-chat sends are owned by SideChatSendStore).
    const { rowId: _rowId, sideChat: _sideChat, ...payload } = message;
    const createdAt = message.arrivedAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `insert into agent_queued_user_messages (
           thread_id, client_request_id, payload_json, created_at
         ) values (?, ?, ?, ?)`
      )
      .run(threadId, message.clientRequestId ?? null, JSON.stringify(payload), createdAt);
    return Number(res.lastInsertRowid);
  }

  removeById(id: number): void {
    this.db
      .prepare("delete from agent_queued_user_messages where id = ?")
      .run(id);
  }

  removeByIds(ids: readonly number[]): void {
    if (ids.length === 0) return;
    if (ids.length === 1) {
      this.removeById(ids[0]!);
      return;
    }
    const runDeletes = () => {
      for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
        const chunk = ids.slice(i, i + SQL_IN_CHUNK);
        const marks = chunk.map(() => "?").join(", ");
        this.db
          .prepare(`delete from agent_queued_user_messages where id in (${marks})`)
          .run(...chunk);
      }
    };
    if (this.db.inTransaction) runDeletes();
    else this.db.transaction(runDeletes).immediate();
  }

  setUnwoken(threadId: string, messageId: string, latestWakeId: string | null): void {
    this.db
      .prepare(
        `insert into agent_unwoken_user_messages (thread_id, message_id, latest_wake_id, created_at)
         values (?, ?, ?, ?)
         on conflict (thread_id) do update set
           message_id = excluded.message_id,
           latest_wake_id = excluded.latest_wake_id,
           created_at = excluded.created_at`
      )
      .run(threadId, messageId, latestWakeId, new Date().toISOString());
  }

  clearUnwoken(threadId: string): void {
    this.db
      .prepare("delete from agent_unwoken_user_messages where thread_id = ?")
      .run(threadId);
  }

  clearThread(threadId: string): void {
    const runDeletes = () => {
      this.db
        .prepare("delete from agent_queued_user_messages where thread_id = ?")
        .run(threadId);
      this.db
        .prepare("delete from agent_unwoken_user_messages where thread_id = ?")
        .run(threadId);
    };
    if (this.db.inTransaction) runDeletes();
    else this.db.transaction(runDeletes).immediate();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedPayload(row: DbQueuedUserMessageRow): QueuedUserMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch (err) {
    logError(`queued user message load (row ${row.id})`, err);
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.content !== "string" || typeof parsed.source !== "string" || parsed.source.length === 0) {
    logError("queued user message load", new Error(`invalid payload shape for row ${row.id}`));
    return null;
  }
  const clientRequestId = typeof parsed.clientRequestId === "string"
    ? parsed.clientRequestId
    : row.client_request_id;
  const openWhenWritten = Array.isArray(parsed.openWhenWritten)
    ? parsed.openWhenWritten.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    rowId: row.id,
    content: parsed.content,
    attachments: Array.isArray(parsed.attachments) ? (parsed.attachments as AgentMessageAttachment[]) : [],
    source: parsed.source as AgentMessageSource,
    sourceThreadId: typeof parsed.sourceThreadId === "string" ? parsed.sourceThreadId : null,
    clientRequestId: clientRequestId ?? null,
    relay: isRecord(parsed.relay) ? (parsed.relay as unknown as RelayMarker) : null,
    answers: Array.isArray(parsed.answers) ? (parsed.answers as AnsweredQuestion[]) : [],
    control: parsed.control === "continue" ? "continue" : null,
    ...(openWhenWritten ? { openWhenWritten } : {}),
    mentions: Array.isArray(parsed.mentions) ? (parsed.mentions as Mention[]) : [],
    pageQuotes: Array.isArray(parsed.pageQuotes) ? (parsed.pageQuotes as PageQuote[]) : [],
    arrivedAt: typeof parsed.arrivedAt === "string" ? parsed.arrivedAt : row.created_at,
    ...(isRecord(parsed.voiceHandoff) ? { voiceHandoff: parsed.voiceHandoff as unknown as VoiceHandoffPart } : {})
  };
}
