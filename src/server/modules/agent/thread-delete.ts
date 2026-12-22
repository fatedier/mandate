import type { Database } from "bun:sqlite";
import type { AgentStore } from "./agent-store.js";
import type { CanvasStore } from "../canvas/canvas-store.js";
import { BackgroundTaskStore } from "./background-task-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { ArchivedThreadDto, ThreadLabelDto } from "../../../shared/api/agents.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import { untitledFallback } from "./manager-threads.js";
import * as fs from "node:fs";
import { NOT_IDLE_SUMMARY } from "../../platform/db/activity-sql.js";
import { toolOutputDirsOfThread } from "../../platform/db/tool-output-retention.js";
import { threadResourcesDir } from "../../platform/fs/resources.js";
import { logError } from "../../platform/logger.js";

const SQL_IN_CHUNK = 400;

interface ThreadDeletionDeps {
  db: Database;
  agentStore: AgentStore;
  canvases: Pick<CanvasStore, "delete">;
  /** Work the runtime holds for a thread that writes to it when it ends: a
   *  turn still stopping, a memory extraction under way. */
  isBusy?: (threadId: string) => boolean;
  sse?: Pick<AgentSseEmitter, "emit">;
  /** Where the threads' tool output lies; the data dir unless a test's. */
  dataDir?: string;
  /** Called before a thread's rows go; what it returns runs once they have
   *  (a duty thread's schedules: the personal agent is told; linked tasks:
   *  their updated DTOs are published after `task_board_threads` is cleaned). */
  onDelete?: (threadId: string, deletedThreadIds: readonly string[]) => (() => void) | null;
  /** The projects a thread's workers ran in, by name, for the archived list. */
  projects?: (threadId: string) => readonly string[];
  /** Bulk lookup for archivedThreads(); avoids N+1 queries across archived rows. */
  archivedProjectsByThread?: (threadIds: readonly string[]) => ReadonlyMap<string, readonly string[]>;
}

export type ThreadDeleteResult =
  | { ok: true; deleted: { threads: number; workers: number; canvases: number } }
  | { ok: false; status: 404 | 409; error: string };

/** What a thread's delete takes: the thread, the workers it owned, their
 *  worker threads, the subagents' threads of all of these, and their canvases. */
interface Holdings {
  threads: string[];
  workers: string[];
  canvases: string[];
}

const STILL_STOPPING = "Its work is still stopping. Try again in a moment.";

/** Rows kept per thread, deleted with it. */
const PER_THREAD = [
  "agent_mailbox", "agent_alarms", "agent_monitors", "agent_monitor_runs", "agent_pane_monitors", "agent_wakes", "manager_stop_checks",
  "agent_reply_tabs", "tool_review_streaks", "personal_thread_tabs", "personal_direct_chats", "agent_message_deletions", "agent_message_seq_floors",
  "agent_question_state", "agent_acp_sessions", "agent_thread_fallback_state", "agent_idle_compaction_clocks", "agent_runtime_section_baselines", "agent_queued_user_messages", "agent_unwoken_user_messages", "thread_labels", "task_board_threads", "skill_review_marks",
  "agent_schedules", "agent_schedule_runs", "agent_duty_threads", "agent_duty_reports", "agent_duty_sidebar"
] as const;

/**
 * Archived manager threads: the list of them, and their deletion for good.
 * Only an archived thread can be deleted (an open one is archived first, which
 * stops its work). A delete takes the thread, the workers it owned (their
 * threads and workers: plans, steps and work items go by their keys), the
 * subagents of both (their threads and tasks), every
 * row kept per thread, the search index, and their canvases with their files.
 * Usage stays — llm calls keep their numbers and lose their words — and so do
 * memories and the personal agent's own records.
 */
export class ThreadDeletion {
  constructor(private readonly deps: ThreadDeletionDeps) {}

  archivedThreads(): ArchivedThreadDto[] {
    const db = this.deps.db;
    const rows = db.prepare(
      `select t.id, t.title, t.archived_at, t.created_at,
              (select m.created_at from agent_messages m where m.thread_id = t.id and ${NOT_IDLE_SUMMARY} order by m.seq desc limit 1) as last_activity_at
         from agent_threads t
        where t.scope = 'manager' and t.archived_at is not null
        order by t.archived_at desc, t.rowid desc`
    ).all() as Array<{ id: string; title: string | null; archived_at: string; created_at: string; last_activity_at: string | null }>;
    if (rows.length === 0) return [];
    const archivedIds = rows.map((row) => row.id);

    // Bulk workers + worker threads owned by archived manager threads (driven
    // from archivedIds so SQLite stays bounded by the archived set without ANALYZE).
    const workerCounts = new Map<string, number>();
    const workerOwner = new Map<string, string>();
    const threadOwner = new Map<string, string>();
    for (const row of rows) threadOwner.set(row.id, row.id);

    for (let i = 0; i < archivedIds.length; i += SQL_IN_CHUNK) {
      const chunk = archivedIds.slice(i, i + SQL_IN_CHUNK);
      const workerRows = db.prepare(
        `select wk.id as worker_id, wk.owner_thread_id, wt.id as worker_thread_id
           from workers wk
           left join agent_threads wt on wt.scope = 'worker' and wt.scope_id = wk.id
          where wk.owner_thread_id in (${marks(chunk)})`
      ).all(...chunk) as Array<{ worker_id: string; owner_thread_id: string; worker_thread_id: string | null }>;
      for (const r of workerRows) {
        if (!workerOwner.has(r.worker_id)) {
          workerOwner.set(r.worker_id, r.owner_thread_id);
          workerCounts.set(r.owner_thread_id, (workerCounts.get(r.owner_thread_id) ?? 0) + 1);
        }
        if (r.worker_thread_id) threadOwner.set(r.worker_thread_id, r.owner_thread_id);
      }
    }

    // Bulk subagent child threads whose parent is any archived manager or worker thread.
    const parentIds = [...threadOwner.keys()];
    for (let i = 0; i < parentIds.length; i += SQL_IN_CHUNK) {
      const chunk = parentIds.slice(i, i + SQL_IN_CHUNK);
      const subRows = db.prepare(
        `select parent_thread_id, child_thread_id from background_tasks
          where parent_thread_id in (${marks(chunk)}) and child_thread_id is not null`
      ).all(...chunk) as Array<{ parent_thread_id: string; child_thread_id: string }>;
      for (const s of subRows) {
        const owner = threadOwner.get(s.parent_thread_id);
        if (owner) threadOwner.set(s.child_thread_id, owner);
      }
    }

    // Bulk canvas counts per owning archived manager thread (deduped by canvas id).
    const canvasSets = new Map<string, Set<string>>();
    const noteCanvas = (owner: string | undefined, canvasId: string) => {
      if (!owner) return;
      let set = canvasSets.get(owner);
      if (!set) { set = new Set(); canvasSets.set(owner, set); }
      set.add(canvasId);
    };
    const allThreadIds = [...threadOwner.keys()];
    for (let i = 0; i < allThreadIds.length; i += SQL_IN_CHUNK) {
      const chunk = allThreadIds.slice(i, i + SQL_IN_CHUNK);
      const cRows = db.prepare(
        `select id, thread_id from canvas_documents where thread_id in (${marks(chunk)})`
      ).all(...chunk) as Array<{ id: string; thread_id: string }>;
      for (const c of cRows) noteCanvas(threadOwner.get(c.thread_id), c.id);
    }
    const allWorkerIds = [...workerOwner.keys()];
    for (let i = 0; i < allWorkerIds.length; i += SQL_IN_CHUNK) {
      const chunk = allWorkerIds.slice(i, i + SQL_IN_CHUNK);
      const cRows = db.prepare(
        `select id, scope_id from canvas_documents where scope = 'worker' and scope_id in (${marks(chunk)})`
      ).all(...chunk) as Array<{ id: string; scope_id: string }>;
      for (const c of cRows) noteCanvas(workerOwner.get(c.scope_id), c.id);
    }

    // Bulk labels for all archived manager threads (driven from archivedIds).
    const labelsByThread = new Map<string, ThreadLabelDto[]>();
    for (let i = 0; i < archivedIds.length; i += SQL_IN_CHUNK) {
      const chunk = archivedIds.slice(i, i + SQL_IN_CHUNK);
      const labelRows = db.prepare(
        `select thread_id, name, by_actor
           from thread_labels
          where thread_id in (${marks(chunk)})
          order by added_at, rowid`
      ).all(...chunk) as Array<{ thread_id: string; name: string; by_actor: string }>;
      for (const l of labelRows) {
        let list = labelsByThread.get(l.thread_id);
        if (!list) { list = []; labelsByThread.set(l.thread_id, list); }
        list.push({ name: l.name, by: l.by_actor as ThreadLabelDto["by"] });
      }
    }

    // Bulk first user-message text for untitled archived threads (matching
    // agentStore.firstUserLine's partial index and line trimming).
    const firstUserLines = new Map<string, string | null>();
    const untitledIds = rows.filter((row) => !row.title).map((row) => row.id);
    for (let i = 0; i < untitledIds.length; i += SQL_IN_CHUNK) {
      const chunk = untitledIds.slice(i, i + SQL_IN_CHUNK);
      const textRows = db.prepare(
        `select t.id as thread_id,
                (select json_extract(m.content, '$.text')
                   from agent_messages m indexed by idx_agent_messages_person
                  where m.thread_id = t.id and m.role = 'user' and m.source in ('user', 'voice') and m.source = 'user' and m.seq > -1
                  order by m.seq asc limit 1) as text
           from agent_threads t
          where t.id in (${marks(chunk)})`
      ).all(...chunk) as Array<{ thread_id: string; text: string | null }>;
      for (const t of textRows) {
        const line = (t.text ?? "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? null;
        firstUserLines.set(t.thread_id, line);
      }
    }

    const bulkProjects = this.deps.archivedProjectsByThread?.(archivedIds);
    return rows.map((row) => ({
      id: row.id,
      title: row.title || (untitledFallback(firstUserLines.get(row.id) ?? null) ?? "New thread"),
      archivedAt: row.archived_at,
      lastActivityAt: row.last_activity_at ?? row.created_at,
      workers: workerCounts.get(row.id) ?? 0,
      canvases: canvasSets.get(row.id)?.size ?? 0,
      labels: labelsByThread.get(row.id) ?? [],
      projects: [...(bulkProjects ? (bulkProjects.get(row.id) ?? []) : (this.deps.projects?.(row.id) ?? []))]
    }));
  }

  delete(threadId: string): ThreadDeleteResult {
    const thread = this.deps.agentStore.getThreadById(threadId);
    if (!thread || thread.scope !== "manager") return { ok: false, status: 404, error: "thread not found" };
    if (!thread.archivedAt) return { ok: false, status: 409, error: "Archive the thread first." };
    const held = this.holdings(threadId);
    // An archive asks its work to stop and does not wait: what is still
    // running would write its result back into rows deleted here.
    if (this.stillWorking(held)) return { ok: false, status: 409, error: STILL_STOPPING };
    // Asked while its rows are there, told once they are gone.
    const tell = this.deps.onDelete?.(threadId, held.threads);
    this.remove(held, null);
    this.deps.sse?.emit(SSE_EVENTS.managerThreadDeleted, { threadId });
    tell?.();
    return { ok: true, deleted: { threads: held.threads.length, workers: held.workers.length, canvases: held.canvases.length } };
  }

  /** A side chat that ended, as an archived thread is deleted: its canvases
   *  go with it, or pass to `canvasesTo` (the conversation it was sent to).
   *  Its work is stopped first (SideChatService); refused while some of it
   *  is still stopping. */
  deleteSideChat(threadId: string, opts: { canvasesTo: string | null }): ThreadDeleteResult {
    const thread = this.deps.agentStore.getThreadById(threadId);
    if (!thread || thread.scope !== "side_chat") return { ok: false, status: 404, error: "side chat not found" };
    const held = this.holdings(threadId);
    if (this.stillWorking(held)) return { ok: false, status: 409, error: STILL_STOPPING };
    this.remove(held, opts.canvasesTo);
    return { ok: true, deleted: { threads: held.threads.length, workers: held.workers.length, canvases: opts.canvasesTo ? 0 : held.canvases.length } };
  }

  /** Whether a side chat's delete would be refused now: a turn, a running
   *  wake or a model call of it still going. Its end waits for this to be
   *  false before anything is sent. */
  sideChatStillWorking(threadId: string): boolean {
    return this.stillWorking(this.holdings(threadId));
  }

  /** The rows, files and canvases of what a delete takes; its canvases go,
   *  or pass to `canvasesTo`'s thread. */
  private remove(held: Holdings, canvasesTo: string | null): void {
    const moved = canvasesTo ? held.canvases : [];
    if (canvasesTo && moved.length > 0) {
      this.deps.db.prepare(`update canvas_documents set thread_id = ? where id in (${marks(moved)})`).run(canvasesTo, ...moved);
    }
    // Files first, one canvas at a time: a folder that cannot go keeps
    // everything after it, to try again.
    const gone = canvasesTo ? [] : held.canvases.flatMap((id) => {
      const canvas = this.deps.canvases.delete(id);
      return canvas ? [canvas] : [];
    });
    this.deps.db.transaction(() => this.deleteRows(held)).immediate();
    this.deps.agentStore.forgetThreads?.(held.threads);
    // Their tool output (spooled results, background commands' output) goes
    // with them, one that cannot go left for the retention pass; and their
    // notes and externalized image blobs.
    const storeDataDir = this.deps.agentStore.dataDir();
    for (const id of held.threads) {
      const dirs = new Set([
        ...toolOutputDirsOfThread(id, this.deps.dataDir),
        threadResourcesDir(id, this.deps.dataDir),
        ...(storeDataDir ? [threadResourcesDir(id, storeDataDir)] : [])
      ]);
      for (const dir of dirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (err) {
          logError("thread delete", err, `could not remove ${dir}`);
        }
      }
    }
    // Each canvas gone (or moved) is told of as one changed on its own is:
    // whatever names it elsewhere (a mention, a link's title, a tab) reads it again.
    for (const canvas of gone) {
      this.deps.sse?.emit(SSE_EVENTS.canvasUpdated, { canvasId: canvas.id, workerId: canvas.scope === "worker" ? canvas.scopeId : null });
    }
    for (const id of moved) this.deps.sse?.emit(SSE_EVENTS.canvasUpdated, { canvasId: id, workerId: null });
  }

  /** Every archived thread whose work has stopped; `skipped`: those still stopping. */
  deleteAllArchived(): { ok: true; count: number; skipped: number } {
    let count = 0;
    let skipped = 0;
    for (const thread of this.archivedThreads()) {
      const result = this.delete(thread.id);
      if (result.ok) count += 1;
      else if (result.status === 409) skipped += 1;
    }
    return { ok: true, count, skipped };
  }

  private stillWorking(held: Holdings): boolean {
    if (held.threads.some((id) => this.deps.isBusy?.(id))) return true;
    const db = this.deps.db;
    const t = marks(held.threads);
    if (db.prepare(`select 1 from agent_wakes where thread_id in (${t}) and status = 'running' limit 1`).get(...held.threads)) return true;
    const ids = [...held.threads, ...held.workers];
    return Boolean(db.prepare(`select 1 from llm_calls where scope_id in (${marks(ids)}) and status = 'running' limit 1`).get(...ids));
  }

  private holdings(threadId: string): Holdings {
    const db = this.deps.db;
    const workers = (db.prepare("select id from workers where owner_thread_id = ?").all(threadId) as Array<{ id: string }>).map((r) => r.id);
    const workerThreads = workers.length === 0 ? [] : (db.prepare(
      `select id from agent_threads where scope = 'worker' and scope_id in (${marks(workers)})`
    ).all(...workers) as Array<{ id: string }>).map((r) => r.id);
    // Their subagents' hidden threads go with them.
    const parents = [threadId, ...workerThreads];
    const threads = [...parents, ...new BackgroundTaskStore(db).childThreadIdsOf(parents)];
    const canvases = (db.prepare(
      `select id from canvas_documents
        where thread_id in (${marks(threads)})
           ${workers.length > 0 ? `or (scope = 'worker' and scope_id in (${marks(workers)}))` : ""}`
    ).all(...threads, ...workers) as Array<{ id: string }>).map((r) => r.id);
    return { threads, workers, canvases };
  }

  private deleteRows(held: Holdings): void {
    const db = this.deps.db;
    const t = marks(held.threads);
    const threads = held.threads;
    // The search index: an entry's words live in the words index by the rowid kept for it.
    db.prepare(`delete from agent_message_search_words where rowid in (select k.word_rowid from agent_message_search_word_keys k join agent_message_search_entries e on e.id = k.entry_id where e.thread_id in (${t}))`).run(...threads);
    db.prepare(`delete from agent_message_search_word_keys where entry_id in (select id from agent_message_search_entries where thread_id in (${t}))`).run(...threads);
    db.prepare(`delete from agent_message_search_entries where thread_id in (${t})`).run(...threads);
    db.prepare(`delete from agent_message_search_skipped where message_id in (select id from agent_messages where thread_id in (${t}))`).run(...threads);
    db.prepare(`delete from agent_messages where thread_id in (${t})`).run(...threads);
    for (const table of PER_THREAD) db.prepare(`delete from ${table} where thread_id in (${t})`).run(...threads);
    if (held.workers.length > 0) {
      const workerMarks = marks(held.workers);
      const workers = held.workers;
      db.prepare(`delete from pane_metadata where worker_id in (${workerMarks})`).run(...workers);
      db.prepare(`delete from workers where id in (${workerMarks})`).run(...workers);
    }
    // The subagents' tasks, by their parents (the children are among these threads).
    db.prepare(`delete from background_tasks where parent_thread_id in (${t})`).run(...threads);
    db.prepare(`delete from agent_threads where id in (${t})`).run(...threads);
  }
}

/** Bulk project names for archived manager threads, matching workRanIn's order
 *  (worker created_at asc, active before archived on ties, then archived_at desc,
 *  deduped by project_id). Bounded by the already-selected threadIds when passed. */
export function archivedProjectsByThread(db: Database, threadIds?: readonly string[]): Map<string, string[]> {
  type ProjectWorkerRow = {
    owner_thread_id: string;
    project_id: string;
    created_at: string;
    archived_at: string | null;
    project_name: string;
    worker_rowid: number;
  };
  const byThread = new Map<string, Array<{ projectId: string; createdAt: string; archivedAt: string | null; name: string; rowid: number }>>();
  const collect = (rows: ProjectWorkerRow[]) => {
    for (const r of rows) {
      let list = byThread.get(r.owner_thread_id);
      if (!list) { list = []; byThread.set(r.owner_thread_id, list); }
      list.push({ projectId: r.project_id, createdAt: r.created_at, archivedAt: r.archived_at, name: r.project_name, rowid: r.worker_rowid });
    }
  };
  if (threadIds) {
    if (threadIds.length === 0) return new Map();
    for (let i = 0; i < threadIds.length; i += SQL_IN_CHUNK) {
      const chunk = threadIds.slice(i, i + SQL_IN_CHUNK);
      collect(db.prepare(
        `select wk.owner_thread_id, wk.project_id, wk.created_at, wk.archived_at, p.name as project_name, wk.rowid as worker_rowid
           from workers wk
           join projects p on p.id = wk.project_id
          where wk.owner_thread_id in (${marks(chunk)})`
      ).all(...chunk) as ProjectWorkerRow[]);
    }
  } else {
    collect(db.prepare(
      `select wk.owner_thread_id, wk.project_id, wk.created_at, wk.archived_at, p.name as project_name, wk.rowid as worker_rowid
         from agent_threads mt
         join workers wk on wk.owner_thread_id = mt.id
         join projects p on p.id = wk.project_id
        where mt.scope = 'manager' and mt.archived_at is not null`
    ).all() as ProjectWorkerRow[]);
  }
  const result = new Map<string, string[]>();
  for (const [threadId, entries] of byThread) {
    entries.sort((a, b) => {
      const created = a.createdAt.localeCompare(b.createdAt);
      if (created !== 0) return created;
      if (a.archivedAt === null && b.archivedAt !== null) return -1;
      if (a.archivedAt !== null && b.archivedAt === null) return 1;
      if (a.archivedAt !== null && b.archivedAt !== null) {
        const archived = b.archivedAt.localeCompare(a.archivedAt);
        if (archived !== 0) return archived;
      }
      return a.rowid - b.rowid;
    });
    const names: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.projectId)) continue;
      seen.add(entry.projectId);
      if (entry.name) names.push(entry.name);
    }
    if (names.length > 0) result.set(threadId, names);
  }
  return result;
}

function marks(values: readonly unknown[]): string {
  return values.map(() => "?").join(",");
}
