import type { Database } from "bun:sqlite";
import type { AgentScope, AgentThreadDto } from "../../../shared/api-contracts.js";
import type { ThreadLabelDto } from "../../../shared/api/agents.js";
import type { ReasoningEffort, ServiceTier } from "../../../shared/settings.js";
import { labelKey } from "../../../shared/labels.js";
import { newId } from "../../platform/ids.js";

/** A thread's own reasoning effort and service tier; null: its route's. */
export interface ThreadModelSettings {
  reasoningEffort: ReasoningEffort | null;
  serviceTier: ServiceTier | null;
}

interface RawThread {
  id: string;
  scope: string;
  scope_id: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  title: string | null;
  seen_seq: number;
}

const THREAD_COLUMNS = `id, scope, scope_id,
  created_at, updated_at, archived_at, title, seen_seq`;

function toThread(r: RawThread): AgentThreadDto {
  return {
    id: r.id,
    scope: r.scope as AgentScope,
    scopeId: r.scope_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
    title: r.title ?? null,
    seenSeq: r.seen_seq ?? 0
  };
}

/** Persistence for `agent_threads` and `thread_labels`. Delegated to by `AgentStore`. */
export class AgentThreadStore {
  private managerThreadCreated = new Set<(thread: AgentThreadDto) => void>();

  constructor(private db: Database) {}

  /** Every manager thread this store opens, whichever path opened it (a
   *  worker created without one, an adopted project, a fallback): a client
   *  learns of a thread only when it is published. */
  onManagerThreadCreated(listener: (thread: AgentThreadDto) => void): () => void {
    this.managerThreadCreated.add(listener);
    return () => { this.managerThreadCreated.delete(listener); };
  }

  getThreadById(id: string): AgentThreadDto | null {
    const r = this.db
      .prepare(
        `select ${THREAD_COLUMNS}
       from agent_threads where id = ?`
      )
      .get(id) as RawThread | undefined;
    return r ? toThread(r) : null;
  }

  /** The model a thread was switched to (`provider/model`); null: its route's. */
  threadModelOverride(threadId: string): string | null {
    const row = this.db.prepare(`select model_override from agent_threads where id = ?`).get(threadId) as { model_override: string | null } | undefined;
    return row?.model_override ?? null;
  }

  /** Sets or clears it; false when the thread is gone. */
  setThreadModelOverride(threadId: string, modelRef: string | null): boolean {
    return this.db.prepare(`update agent_threads set model_override = ? where id = ?`).run(modelRef, threadId).changes > 0;
  }

  /** The thread's own reasoning effort and service tier; null: its route's. */
  threadModelSettings(threadId: string): ThreadModelSettings {
    const row = this.db.prepare(`select reasoning_effort, service_tier from agent_threads where id = ?`)
      .get(threadId) as { reasoning_effort: string | null; service_tier: string | null } | undefined;
    return {
      reasoningEffort: (row?.reasoning_effort ?? null) as ReasoningEffort | null,
      serviceTier: (row?.service_tier ?? null) as ServiceTier | null
    };
  }

  /** Sets both; null clears back to the route's default. */
  setThreadModelSettings(threadId: string, settings: ThreadModelSettings): void {
    this.db.prepare(`update agent_threads set reasoning_effort = ?, service_tier = ? where id = ?`)
      .run(settings.reasoningEffort, settings.serviceTier, threadId);
  }

  /** The newest thread of a worker, archived or not: an archived
   *  worker's conversation is archived with it. */
  latestMainThreadId(scope: "worker", scopeId: string): string | null {
    const r = this.db.prepare(
      `select id from agent_threads
        where scope = ? and scope_id = ?
        order by created_at desc, rowid desc limit 1`
    ).get(scope, scopeId) as { id: string } | undefined;
    return r?.id ?? null;
  }

  /** The open personal agent thread, or null before its first use. */
  openPersonalThread(): AgentThreadDto | null {
    const r = this.db.prepare(
      `select ${THREAD_COLUMNS} from agent_threads
        where scope = 'personal' and archived_at is null limit 1`
    ).get() as RawThread | undefined;
    return r ? toThread(r) : null;
  }

  /** The one personal agent thread, created on first use. Never published as a
   *  manager thread: it is not one. */
  getOrCreatePersonalThread(): AgentThreadDto {
    const existing = this.openPersonalThread();
    if (existing) return existing;
    const id = newId("thr");
    const now = new Date().toISOString();
    try {
      this.db.prepare(
        `insert into agent_threads (id, scope, scope_id, created_at, updated_at)
         values (?, 'personal', null, ?, ?)`
      ).run(id, now, now);
    } catch {
      // A concurrent create won the singleton index; take its thread.
      const winner = this.openPersonalThread();
      if (winner) return winner;
      throw new Error("failed to create or find the personal agent's thread");
    }
    return this.getThreadById(id)!;
  }

  /** Returns the main (user-facing) thread for a scope+scopeId, or null. */
  getThreadByScope(scope: AgentScope, scopeId: string | null): AgentThreadDto | null {
    if (scope === "personal") return this.openPersonalThread();
    // Test shim: there is no single manager thread any more.
    // Production code calls latestManagerThread() or addresses a thread by id;
    // tests/manager-thread-residue.test.ts keeps it that way.
    if (scope === "manager") return this.latestOpenManagerThread();
    // `=` for an id, so the open-thread index answers (`is ?` cannot use it).
    const r = (scopeId === null
      ? this.db.prepare(`select ${THREAD_COLUMNS} from agent_threads where scope = ? and scope_id is null and archived_at is null`).get(scope)
      : this.db.prepare(`select ${THREAD_COLUMNS} from agent_threads where scope = ? and scope_id = ? and archived_at is null`).get(scope, scopeId)
    ) as RawThread | undefined;
    return r ? toThread(r) : null;
  }

  getOrCreateThread(scope: AgentScope, scopeId: string | null): AgentThreadDto {
    if (scope === "personal") return this.getOrCreatePersonalThread();
    if (scope === "manager") return this.latestManagerThread();
    const existing = this.getThreadByScope(scope, scopeId);
    if (existing) return existing;
    const id = newId("thr");
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `insert into agent_threads (id, scope, scope_id, created_at, updated_at)
         values (?, ?, ?, ?, ?)`
        )
        .run(id, scope, scopeId, now, now);
    } catch {
      // Concurrent create lost the unique-index race; re-fetch.
      const winner = this.getThreadByScope(scope, scopeId);
      if (winner) return winner;
      throw new Error(`failed to create or find thread for ${scope}/${scopeId}`);
    }
    return this.getThreadById(id)!;
  }

  listOpenManagerThreads(): AgentThreadDto[] {
    const rows = this.db.prepare(
      `select ${THREAD_COLUMNS} from agent_threads
        where scope = 'manager' and archived_at is null
        order by created_at asc, rowid asc`
    ).all() as RawThread[];
    return rows.map(toThread);
  }

  /** Newest archived first. */
  listArchivedManagerThreads(): AgentThreadDto[] {
    const rows = this.db.prepare(
      `select ${THREAD_COLUMNS} from agent_threads
        where scope = 'manager' and archived_at is not null
        order by archived_at desc, rowid desc`
    ).all() as RawThread[];
    return rows.map(toThread);
  }

  /** The open manager thread the user last wrote in; the newest one when
   *  nobody has written yet; null when none is open. "Last" is insertion
   *  order (rowid), not the timestamp: two writes in one millisecond tie on
   *  created_at, and the later one must win. Creates nothing. */
  latestOpenManagerThread(): AgentThreadDto | null {
    const r = this.db.prepare(
      `select ${THREAD_COLUMNS} from agent_threads t
        where t.scope = 'manager' and t.archived_at is null
        order by coalesce((
          select max(m.rowid) from agent_messages m indexed by idx_agent_messages_person
           where m.thread_id = t.id and m.role = 'user' and m.source = 'user'
             -- Implied by the line above; written as idx_agent_messages_person's
             -- own condition, which SQLite needs word for word to read it.
             and m.source in ('user', 'voice')
        ), -1) desc, t.created_at desc, t.rowid desc
        limit 1`
    ).get() as RawThread | undefined;
    return r ? toThread(r) : null;
  }

  /** Where a message goes when nobody named a thread: voice started with no
   *  thread open, a report whose owner is gone. When no thread is open it
   *  opens an ordinary one — titled `titleIfNew` when the caller has a name
   *  for it (a report names it after its worker), untitled otherwise (the
   *  manager names it). */
  latestManagerThread(titleIfNew: string | null = null): AgentThreadDto {
    return this.latestOpenManagerThread() ?? this.createManagerThread(titleIfNew);
  }

  /** A title the server picks (a worker's or a project's name) is the
   *  manager's to rename; one the user asked for is not. */
  createManagerThread(title: string | null = null, { titleByUser = false }: { titleByUser?: boolean } = {}): AgentThreadDto {
    const id = newId("thr");
    const now = new Date().toISOString();
    this.db.prepare(
      `insert into agent_threads (id, scope, scope_id, title, title_by_user, created_at, updated_at)
       values (?, 'manager', null, ?, ?, ?, ?)`
    ).run(id, title, title !== null && titleByUser ? 1 : 0, now, now);
    const thread = this.getThreadById(id)!;
    for (const listener of this.managerThreadCreated) listener(thread);
    return thread;
  }

  /** A subagent's thread: scope "subagent", its task's id as scope id;
   *  never published as a manager thread. Which conversation it works
   *  for is its task's (background_tasks.parent_thread_id): threads carry no
   *  parent link. One thread per task (the open-thread index). */
  createSubagentThread(taskId: string): AgentThreadDto {
    const id = newId("thr");
    const now = new Date().toISOString();
    this.db.prepare(
      `insert into agent_threads (id, scope, scope_id, created_at, updated_at)
       values (?, 'subagent', ?, ?, ?)`
    ).run(id, taskId, now, now);
    return this.getThreadById(id)!;
  }

  /** The side chats there are (one ends deleted, never archived). */
  listOpenSideChatThreads(): AgentThreadDto[] {
    const rows = this.db.prepare(
      `select ${THREAD_COLUMNS} from agent_threads where scope = 'side_chat' and archived_at is null order by created_at, rowid`
    ).all() as RawThread[];
    return rows.map(toThread);
  }

  /** A new side chat's thread, empty until copyConversation fills it. Its
   *  scope_id stays null, as a manager thread's does: the open threads'
   *  unique (scope, scope_id) index would allow one side chat per value. */
  createSideChatThread(): AgentThreadDto {
    const id = newId("thr");
    const now = new Date().toISOString();
    this.db.prepare(
      `insert into agent_threads (id, scope, scope_id, created_at, updated_at)
       values (?, 'side_chat', null, ?, ?)`
    ).run(id, now, now);
    return this.getThreadById(id)!;
  }

  /** The user's title: it always wins, and from then on it stays. */
  setThreadTitle(id: string, title: string): void {
    this.db.prepare(`update agent_threads set title = ?, title_by_user = 1, updated_at = ? where id = ?`)
      .run(title, new Date().toISOString(), id);
  }

  /** The agent names a thread, or renames it when its task changed: never
   *  over a title the user set. Null when there is no such thread. */
  nameThreadByAgent(id: string, title: string):
    | { kind: "named" | "renamed"; previous: string | null }
    | { kind: "same" }
    | { kind: "user"; title: string }
    | null {
    const row = this.db.prepare(`select title, title_by_user from agent_threads where id = ?`)
      .get(id) as { title: string | null; title_by_user: number } | null;
    if (!row) return null;
    if (row.title_by_user && row.title !== null) return { kind: "user", title: row.title };
    if (row.title === title) return { kind: "same" };
    this.db.prepare(`update agent_threads set title = ?, updated_at = ? where id = ?`)
      .run(title, new Date().toISOString(), id);
    return { kind: row.title === null ? "named" : "renamed", previous: row.title };
  }

  /** Only moves forward: a stale tab cannot un-see what another tab saw. */
  markThreadSeen(id: string, seq: number): void {
    this.db.prepare(`update agent_threads set seen_seq = max(seen_seq, ?) where id = ?`)
      .run(Math.max(0, Math.floor(seq)), id);
  }

  archiveThread(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `update agent_threads set archived_at = ?, updated_at = ?
       where id = ? and archived_at is null`
      )
      .run(now, now, id);
  }

  /** Side chats a restart caught being ended (one is archived only for its
   *  end, then deleted): open again, so they can be sent or discarded. */
  reopenSideChatsBeingEnded(except: ReadonlySet<string> = new Set()): number {
    const ids = [...except];
    return this.db.prepare(
      `update agent_threads set archived_at = NULL where scope = 'side_chat' and archived_at is not null
         ${ids.length > 0 ? `and id not in (${ids.map(() => "?").join(",")})` : ""}`
    ).run(...ids).changes;
  }

  /** Open again: a side chat whose end was refused while its work stopped. */
  unarchiveThread(id: string): void {
    this.db.prepare(`update agent_threads set archived_at = NULL, updated_at = ? where id = ?`).run(new Date().toISOString(), id);
  }

  restoreMainThread(scope: AgentScope, scopeId: string | null): AgentThreadDto | null {
    const existing = this.getThreadByScope(scope, scopeId);
    if (existing) return existing;
    const archived = this.db
      .prepare(
        `select ${THREAD_COLUMNS}
       from agent_threads
       where scope = ? and scope_id is ?
         and archived_at is not null
       order by archived_at desc, updated_at desc, created_at desc
       limit 1`
      )
      .get(scope, scopeId) as RawThread | undefined;
    if (!archived) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(`update agent_threads set archived_at = NULL, updated_at = ? where id = ?`)
      .run(now, archived.id);
    return this.getThreadById(archived.id);
  }

  /** A thread's labels, in the order they were put on. */
  threadLabels(threadId: string): ThreadLabelDto[] {
    const rows = this.db.prepare(`select name, by_actor from thread_labels where thread_id = ? order by added_at, rowid`).all(threadId) as Array<{ name: string; by_actor: string }>;
    return rows.map((row) => ({ name: row.name, by: row.by_actor as ThreadLabelDto["by"] }));
  }

  /** The spelling some thread already has for a name; null when none has it. */
  threadLabelSpelling(name: string): string | null {
    const row = this.db.prepare(`select name from thread_labels where name_key = ? order by added_at, rowid limit 1`).get(labelKey(name)) as { name: string } | null;
    return row?.name ?? null;
  }

  /** A label on a thread, or its author changed when it is there. */
  putThreadLabel(threadId: string, name: string, by: ThreadLabelDto["by"], at: string): void {
    this.db.prepare(
      `insert into thread_labels (thread_id, name, name_key, by_actor, added_at) values (?, ?, ?, ?, ?)
        on conflict (thread_id, name_key) do update set by_actor = excluded.by_actor`
    ).run(threadId, name, labelKey(name), by, at);
  }

  removeThreadLabel(threadId: string, name: string): boolean {
    return this.db.prepare(`delete from thread_labels where thread_id = ? and name_key = ?`).run(threadId, labelKey(name)).changes > 0;
  }
}
