import type { Database } from "bun:sqlite";
import type { AgentMessageDto } from "../../../shared/api-contracts.js";
import type {
  AgentMessageContent,
  AgentMessageSource,
  AgentRole
} from "../../../shared/agent-message-types.js";
import { newId } from "../../platform/ids.js";

type AgentMailboxStatus = "queued" | "delivered";

export interface AgentMailboxItem {
  id: string;
  threadId: string;
  role: AgentRole;
  source: AgentMessageSource;
  sourceThreadId: string | null;
  content: AgentMessageContent;
  triggerTurn: boolean;
  status: AgentMailboxStatus;
  wakeId: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface MailboxAppendMessageInput {
  threadId: string;
  role: AgentRole;
  source: AgentMessageSource;
  content: AgentMessageContent;
  sourceThreadId?: string | null;
  wakeId?: string | null;
}

const MAILBOX_COLUMNS = `id, thread_id, role, source, source_thread_id, content,
  trigger_turn, status, wake_id,
  created_at, delivered_at`;

interface RawMailbox {
  id: string;
  thread_id: string;
  role: string;
  source: string;
  source_thread_id: string | null;
  content: string;
  trigger_turn: number;
  status: string;
  wake_id: string | null;
  created_at: string;
  delivered_at: string | null;
}

function toMailboxItem(r: RawMailbox): AgentMailboxItem {
  return {
    id: r.id,
    threadId: r.thread_id,
    role: r.role as AgentRole,
    source: r.source as AgentMessageSource,
    sourceThreadId: r.source_thread_id,
    content: JSON.parse(r.content) as AgentMessageContent,
    triggerTurn: r.trigger_turn === 1,
    status: r.status as AgentMailboxStatus,
    wakeId: r.wake_id,
    createdAt: r.created_at,
    deliveredAt: r.delivered_at
  };
}

export class AgentMailboxStore {
  constructor(
    private readonly db: Database,
    private readonly appendMessage: (input: MailboxAppendMessageInput) => AgentMessageDto
  ) {}

  enqueueMailboxMessage(input: {
    threadId: string;
    role: AgentRole;
    source: AgentMessageSource;
    content: AgentMessageContent;
    sourceThreadId?: string | null;
    triggerTurn?: boolean;
  }): AgentMailboxItem {
    const id = newId("mbx");
    const now = new Date().toISOString();
    const content = input.content;
    this.db
      .prepare(
        `insert into agent_mailbox
        (id, thread_id, role, source, source_thread_id, content,
         trigger_turn, status, created_at)
       values (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
      )
      .run(
        id,
        input.threadId,
        input.role,
        input.source,
        input.sourceThreadId ?? null,
        JSON.stringify(content),
        input.triggerTurn === false ? 0 : 1,
        now
      );
    return this.getMailboxItemById(id)!;
  }

  getMailboxItemById(id: string): AgentMailboxItem | null {
    const r = this.db
      .prepare(
        `select ${MAILBOX_COLUMNS}
       from agent_mailbox where id = ?`
      )
      .get(id) as RawMailbox | undefined;
    return r ? toMailboxItem(r) : null;
  }

  /** Distinct sources of the thread's undelivered mailbox messages that start
   *  a turn. */
  queuedMailboxSources(threadId: string): AgentMessageSource[] {
    const rows = this.db.prepare(
      `select distinct source from agent_mailbox
        where thread_id = ? and status = 'queued' and trigger_turn = 1`
    ).all(threadId) as Array<{ source: AgentMessageSource }>;
    return rows.map((r) => r.source);
  }

  listThreadIdsWithQueuedMailboxMessages(): string[] {
    const rows = this.db
      .prepare(
        // From the threads (a few hundred), each looked up in the mailbox's
        // index (cross join keeps that order): driven from the mailbox, a
        // plan with no statistics reads every message it ever held. Each
        // thread goes by its first queued message (the one written first),
        // and threads by that message's time, then id.
        `select thread_id from (
           select t.id as thread_id, m.created_at, m.id,
                  row_number() over (partition by t.id order by m.rowid asc) as nth
             from agent_threads t
             cross join agent_mailbox m
            where t.archived_at is null
              and m.thread_id = t.id
              and m.status = 'queued'
              and m.trigger_turn = 1
         )
         where nth = 1
         order by created_at asc, id asc`
      )
      .all() as Array<{ thread_id: string }>;
    return rows.map((row) => row.thread_id);
  }

  listThreadIdsWithPassiveMailboxSource(source: AgentMessageSource): string[] {
    const rows = this.db
      .prepare(
        `select distinct t.id as thread_id
           from agent_threads t
           cross join agent_mailbox m
          where t.archived_at is null
            and m.thread_id = t.id
            and m.status = 'queued'
            and m.trigger_turn = 0
            and m.source = ?`
      )
      .all(source) as Array<{ thread_id: string }>;
    return rows.map((row) => row.thread_id);
  }

  listMailboxMessagesDeliveredToWake(wakeId: string): AgentMailboxItem[] {
    const rows = this.db
      .prepare(
        `select ${MAILBOX_COLUMNS}
         from agent_mailbox
        where wake_id = ? and status = 'delivered'
        order by created_at asc, id asc`
      )
      .all(wakeId) as RawMailbox[];
    return rows.map(toMailboxItem);
  }

  /** `metadataFor` adds to a text message's metadata as it is written. */
  drainMailboxToMessages(
    threadId: string,
    wakeId: string,
    limit = 50,
    metadataFor?: (item: AgentMailboxItem) => Record<string, unknown> | null
  ): AgentMessageDto[] {
    return this.db.transaction(() => {
      const delivered: AgentMessageDto[] = [];
      const rows = this.db
        .prepare(
          `select ${MAILBOX_COLUMNS}
         from agent_mailbox
         where thread_id = ? and status = 'queued'
         order by (source = 'restart-recovery') desc, created_at asc, id asc
         limit ?`
        )
        .all(threadId, limit) as RawMailbox[];
      if (rows.length === 0) return delivered;

      const now = new Date().toISOString();
      const markDelivered = this.db.prepare(
        `update agent_mailbox
         set status = 'delivered', wake_id = ?, delivered_at = ?
         where id = ? and status = 'queued'`
      );
      for (const row of rows) {
        const item = toMailboxItem(row);
        const added = item.content.type === "text" ? metadataFor?.(item) ?? null : null;
        const message = this.appendMessage({
          threadId: item.threadId,
          role: item.role,
          source: item.source,
          sourceThreadId: item.sourceThreadId,
          wakeId: item.source === "restart-recovery" ? wakeId : null,
          // It waited in the mailbox: the model reads the time it came.
          content: item.content.type === "text"
            ? { ...item.content, arrivedAt: item.createdAt, ...(added ? { metadata: { ...item.content.metadata, ...added } } : {}) }
            : item.content
        });
        markDelivered.run(wakeId, now, item.id);
        delivered.push(message);
      }
      return delivered;
    }).immediate();
  }

  /** Moves queued non-waking (`trigger_turn = 0`) mailbox notes of one source
   *  into the thread's transcript when the thread rests, without starting a wake. */
  drainPassiveMailboxToMessages(
    threadId: string,
    source: AgentMessageSource,
    limit = 500
  ): AgentMessageDto[] {
    return this.db.transaction(() => {
      const delivered: AgentMessageDto[] = [];
      const rows = this.db
        .prepare(
          `select ${MAILBOX_COLUMNS}
         from agent_mailbox
         where thread_id = ? and source = ? and trigger_turn = 0 and status = 'queued'
         order by created_at asc, id asc
         limit ?`
        )
        .all(threadId, source, limit) as RawMailbox[];
      if (rows.length === 0) return delivered;

      const now = new Date().toISOString();
      const markDelivered = this.db.prepare(
        `update agent_mailbox
         set status = 'delivered', wake_id = null, delivered_at = ?
         where id = ? and status = 'queued'`
      );
      for (const row of rows) {
        const item = toMailboxItem(row);
        const message = this.appendMessage({
          threadId: item.threadId,
          role: item.role,
          source: item.source,
          sourceThreadId: item.sourceThreadId,
          wakeId: null,
          content: item.content.type === "text"
            ? { ...item.content, arrivedAt: item.createdAt }
            : item.content
        });
        markDelivered.run(now, item.id);
        delivered.push(message);
      }
      return delivered;
    }).immediate();
  }
}
