import type { Database } from "bun:sqlite";
import {
  isBookmarkKind,
  MAX_BOOKMARK_NOTE_CHARS,
  MAX_BOOKMARK_REPLY_CHARS,
  type BookmarkDetailDto,
  type BookmarkDto,
  type CreateBookmarkBody,
  type UpdateBookmarkBody
} from "../../../shared/api/bookmarks.js";
import { SSE_EVENTS } from "../../../shared/api/sse.js";
import { TASK_STATUS_LABEL } from "../../../shared/task-board.js";
import type { AgentStore } from "../agent/agent-store.js";
import { threadDisplayTitle, untitledFallback } from "../agent/manager-threads.js";
import type { CanvasStore } from "../canvas/canvas-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { TaskBoardService } from "../task-board/task-board-service.js";
import type { WorkersStore } from "../workers/workers-store.js";
import { BookmarksStore, type StoredBookmarkDetailRow, type StoredBookmarkRow } from "./bookmarks-store.js";
import { derivePlainExcerpt, deriveReplyTitle, normalizeBookmarkTitle } from "./bookmarks-text.js";

export class BookmarkRefusal extends Error {
  constructor(message: string, readonly status: 400 | 404 = 400) {
    super(message);
  }
}

export interface BookmarksServiceDeps {
  db: Database;
  sse: Pick<AgentSseEmitter, "emit">;
  agentStore: Pick<AgentStore, "getThreadById" | "getMessageById" | "firstUserLine" | "sideChatStartSeq">;
  canvasStore: Pick<CanvasStore, "titlesOf">;
  taskBoard: Pick<TaskBoardService, "detail">;
  workersStore?: Pick<WorkersStore, "getById">;
  personalAgentName: () => string;
}

function threadHrefOf(threadId: string, scope: string): string | null {
  if (scope === "personal") return "/agent";
  if (scope === "side_chat") return `/agent/side-chats/${encodeURIComponent(threadId)}`;
  if (scope === "manager") return `/threads/${encodeURIComponent(threadId)}`;
  return null;
}

/** Coordinates bookmark creation, removal, live-target hydration, and SSE broadcast. */
export class BookmarksService {
  private readonly store: BookmarksStore;

  constructor(private readonly deps: BookmarksServiceDeps) {
    this.store = new BookmarksStore(deps.db);
  }

  /** Resolves a thread's display title respecting side-chat fork boundaries and worker names. */
  private resolveThreadTitle(thread: { id: string; scope: string; scopeId: string | null; title: string | null }): string {
    if (thread.scope === "personal") return this.deps.personalAgentName();
    if (thread.scope === "worker" && thread.scopeId) {
      const worker = this.deps.workersStore?.getById(thread.scopeId) ?? null;
      if (worker?.name) return worker.name;
    }
    if (thread.scope === "side_chat") {
      const start = this.deps.agentStore.sideChatStartSeq(thread.id) ?? 0;
      return thread.title ?? untitledFallback(this.deps.agentStore.firstUserLine(thread.id, start)) ?? "Side chat";
    }
    return threadDisplayTitle(this.deps.agentStore, thread.id);
  }

  /** Resolves the in-app navigation href for a thread, including worker tabs inside their owner thread. */
  private resolveThreadHref(thread: { id: string; scope: string; scopeId: string | null; archivedAt: string | null }): string | null {
    if (thread.scope === "side_chat" && thread.archivedAt) return null;
    if (thread.scope === "worker" && thread.scopeId) {
      const worker = this.deps.workersStore?.getById(thread.scopeId) ?? null;
      if (worker?.ownerThreadId && this.deps.agentStore.getThreadById(worker.ownerThreadId)) {
        return `/threads/${encodeURIComponent(worker.ownerThreadId)}?worker=${encodeURIComponent(worker.id)}&tab=chat`;
      }
      return null;
    }
    return threadHrefOf(thread.id, thread.scope);
  }

  private normalizeNote(raw: unknown): string {
    if (raw === undefined || raw === null) return "";
    if (typeof raw !== "string") {
      throw new BookmarkRefusal("note must be a string", 400);
    }
    const trimmed = raw.trim();
    if (trimmed.length > MAX_BOOKMARK_NOTE_CHARS) {
      throw new BookmarkRefusal(`note is longer than ${MAX_BOOKMARK_NOTE_CHARS.toLocaleString("en-US")} characters`, 400);
    }
    return trimmed;
  }

  private hydrateRow(
    row: StoredBookmarkRow,
    canvasTitles: ReadonlyMap<string, { title: string; kind: string }>
  ): BookmarkDto {
    const customTitle = row.custom_title?.trim() || null;
    const note = row.note ?? "";
    if (row.kind === "canvas") {
      const live = canvasTitles.get(row.target_id);
      const kindWord = live?.kind === "design" ? "Design" : "Report";
      return {
        id: row.id,
        kind: "canvas",
        targetId: row.target_id,
        threadId: null,
        title: customTitle ?? (live ? live.title : row.title),
        customTitle: Boolean(customTitle),
        note,
        excerpt: row.excerpt,
        sourceLabel: live ? kindWord : (row.source_label ?? "Report"),
        targetExists: Boolean(live),
        repliedAt: null,
        hasBody: false,
        meta: live ? live.kind : (row.source_label === "Design" ? "design" : "report"),
        href: live ? `/canvas/${encodeURIComponent(row.target_id)}` : null,
        createdAt: row.created_at
      };
    }

    if (row.kind === "thread") {
      const thread = this.deps.agentStore.getThreadById(row.target_id);
      const reachable = Boolean(thread && !(thread.scope === "side_chat" && thread.archivedAt));
      const archived = Boolean(thread?.archivedAt);
      const liveTitle = thread ? this.resolveThreadTitle(thread) : row.title;
      return {
        id: row.id,
        kind: "thread",
        targetId: row.target_id,
        threadId: null,
        title: customTitle ?? liveTitle,
        customTitle: Boolean(customTitle),
        note,
        excerpt: row.excerpt,
        sourceLabel: reachable ? (archived ? "Archived thread" : "Thread") : (row.source_label ?? "Thread"),
        targetExists: reachable,
        repliedAt: null,
        hasBody: false,
        meta: reachable ? (archived ? "archived" : "active") : null,
        href: reachable && thread ? this.resolveThreadHref(thread) : null,
        createdAt: row.created_at
      };
    }

    if (row.kind === "task") {
      const detail = this.deps.taskBoard.detail(row.target_id);
      const task = detail && !detail.deletedAt ? detail : null;
      const statusLabel = task ? TASK_STATUS_LABEL[task.status] : null;
      const liveExcerpt = task ? derivePlainExcerpt(task.description || task.result || "") : "";
      return {
        id: row.id,
        kind: "task",
        targetId: row.target_id,
        threadId: null,
        title: customTitle ?? (task ? task.title : row.title),
        customTitle: Boolean(customTitle),
        note,
        excerpt: task ? liveExcerpt : row.excerpt,
        sourceLabel: statusLabel ? `Task · ${statusLabel}` : (row.source_label ?? "Task"),
        targetExists: Boolean(task),
        repliedAt: null,
        hasBody: false,
        meta: task ? task.status : null,
        href: task ? `/tasks/${encodeURIComponent(row.target_id)}` : null,
        createdAt: row.created_at
      };
    }

    // Reply bookmark: snapshot text stays readable even if the source thread is compacted, archived, or deleted.
    const thread = row.thread_id ? this.deps.agentStore.getThreadById(row.thread_id) : null;
    const worker = thread?.scope === "worker" && thread.scopeId ? (this.deps.workersStore?.getById(thread.scopeId) ?? null) : null;
    const sourceLabel = thread ? this.resolveThreadTitle(thread) : row.source_label;
    const href = thread ? this.resolveThreadHref(thread) : null;
    const sourceReachable = Boolean(thread && !(thread.scope === "side_chat" && thread.archivedAt));
    const meta = thread
      ? (!sourceReachable
        ? "deleted"
        : thread.archivedAt || worker?.archivedAt
          ? "archived"
          : thread.scope === "personal"
            ? "personal"
            : thread.scope === "worker"
              ? "worker"
              : "thread")
      : "deleted";
    return {
      id: row.id,
      kind: "reply",
      targetId: row.target_id,
      threadId: row.thread_id,
      title: customTitle ?? row.title,
      customTitle: Boolean(customTitle),
      note,
      excerpt: row.excerpt,
      sourceLabel,
      targetExists: sourceReachable,
      repliedAt: row.replied_at,
      hasBody: row.has_body === 1,
      meta,
      href,
      createdAt: row.created_at
    };
  }

  private canvasTitleMap(rows: readonly StoredBookmarkRow[]): Map<string, { title: string; kind: string }> {
    const ids = rows.filter((r) => r.kind === "canvas").map((r) => r.target_id);
    if (ids.length === 0) return new Map();
    return new Map(this.deps.canvasStore.titlesOf(ids).map((c) => [c.id, { title: c.title, kind: c.kind }]));
  }

  private toDetailDto(row: StoredBookmarkDetailRow): BookmarkDetailDto {
    const dto = this.hydrateRow(row, this.canvasTitleMap([row]));
    return { ...dto, body: row.body };
  }

  list(): BookmarkDto[] {
    const rows = this.store.list();
    const canvases = this.canvasTitleMap(rows);
    return rows.map((row) => this.hydrateRow(row, canvases));
  }

  getDetail(id: string): BookmarkDetailDto {
    const row = this.store.getById(id);
    if (!row) throw new BookmarkRefusal("bookmark not found", 404);
    return this.toDetailDto(row);
  }

  private publish(): void {
    this.deps.sse.emit(SSE_EVENTS.bookmarks, { bookmarks: this.list() });
  }

  create(body: CreateBookmarkBody): BookmarkDetailDto {
    if (!isBookmarkKind(body.kind)) {
      throw new BookmarkRefusal("kind must be reply, canvas, thread, or task", 400);
    }
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    if (!targetId) {
      throw new BookmarkRefusal("targetId must not be empty", 400);
    }

    const explicitTitle = typeof body.title === "string" && body.title.trim() ? body.title : null;
    const customTitle = explicitTitle ? normalizeBookmarkTitle(explicitTitle, "Saved item") : null;
    const note = this.normalizeNote(body.note);

    if (body.kind === "reply") {
      const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (!threadId) throw new BookmarkRefusal("threadId is required for reply bookmarks", 400);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) throw new BookmarkRefusal("text must not be empty for reply bookmarks", 400);
      if (text.length > MAX_BOOKMARK_REPLY_CHARS) {
        throw new BookmarkRefusal(`text is longer than ${MAX_BOOKMARK_REPLY_CHARS.toLocaleString("en-US")} characters`, 400);
      }
      const thread = this.deps.agentStore.getThreadById(threadId);
      if (!thread) throw new BookmarkRefusal("source thread not found", 404);
      const message = this.deps.agentStore.getMessageById(targetId);
      if (!message || message.threadId !== threadId || message.role !== "assistant") {
        throw new BookmarkRefusal("reply not found in this thread", 404);
      }
      const title = deriveReplyTitle(text);
      const excerpt = derivePlainExcerpt(text, true);
      const sourceLabel = this.resolveThreadTitle(thread);
      const { row, created } = this.store.create({
        kind: "reply",
        targetId,
        threadId,
        title,
        customTitle,
        note,
        excerpt,
        sourceLabel,
        repliedAt: message.createdAt,
        body: text
      });
      if (created) this.publish();
      return this.toDetailDto(row);
    }

    if (body.kind === "canvas") {
      const found = this.deps.canvasStore.titlesOf([targetId])[0];
      if (!found) throw new BookmarkRefusal("canvas not found", 404);
      const title = normalizeBookmarkTitle(found.title, "Untitled report");
      const sourceLabel = found.kind === "design" ? "Design" : "Report";
      const { row, created } = this.store.create({
        kind: "canvas",
        targetId,
        threadId: null,
        title,
        customTitle,
        note,
        excerpt: "",
        sourceLabel,
        repliedAt: null,
        body: null
      });
      if (created) this.publish();
      return this.toDetailDto(row);
    }

    if (body.kind === "thread") {
      const thread = this.deps.agentStore.getThreadById(targetId);
      if (!thread || (thread.scope !== "manager" && thread.scope !== "side_chat")) {
        throw new BookmarkRefusal("thread not found", 404);
      }
      const displayTitle = this.resolveThreadTitle(thread);
      const title = normalizeBookmarkTitle(displayTitle, "Untitled thread");
      const firstLineStart = thread.scope === "side_chat" ? (this.deps.agentStore.sideChatStartSeq(thread.id) ?? 0) : 0;
      const firstLine = this.deps.agentStore.firstUserLine(thread.id, firstLineStart) ?? "";
      const excerpt = firstLine && firstLine !== title ? derivePlainExcerpt(firstLine) : "";
      const { row, created } = this.store.create({
        kind: "thread",
        targetId,
        threadId: null,
        title,
        customTitle,
        note,
        excerpt,
        sourceLabel: thread.archivedAt ? "Archived thread" : "Thread",
        repliedAt: null,
        body: null
      });
      if (created) this.publish();
      return this.toDetailDto(row);
    }

    // kind === "task"
    const task = this.deps.taskBoard.detail(targetId);
    if (!task || task.deletedAt) throw new BookmarkRefusal("task not found", 404);
    const title = normalizeBookmarkTitle(task.title, "Untitled task");
    const excerpt = derivePlainExcerpt(task.description || task.result || "");
    const { row, created } = this.store.create({
      kind: "task",
      targetId,
      threadId: null,
      title,
      customTitle,
      note,
      excerpt,
      sourceLabel: `Task · ${TASK_STATUS_LABEL[task.status]}`,
      repliedAt: null,
      body: null
    });
    if (created) this.publish();
    return this.toDetailDto(row);
  }

  update(id: string, body: UpdateBookmarkBody): BookmarkDetailDto {
    const hasTitle = Object.hasOwn(body, "title");
    const hasNote = Object.hasOwn(body, "note");
    if (!hasTitle && !hasNote) {
      throw new BookmarkRefusal("provide title or note to update", 400);
    }
    const patch: { customTitle?: string | null; note?: string } = {};
    if (hasTitle) {
      if (body.title !== null && body.title !== undefined && typeof body.title !== "string") {
        throw new BookmarkRefusal("title must be a string or null", 400);
      }
      const trimmed = typeof body.title === "string" ? body.title.trim() : "";
      patch.customTitle = trimmed ? normalizeBookmarkTitle(trimmed, "") : null;
    }
    if (hasNote) {
      patch.note = this.normalizeNote(body.note);
    }
    const updated = this.store.update(id, patch);
    if (!updated) throw new BookmarkRefusal("bookmark not found", 404);
    this.publish();
    return this.toDetailDto(updated);
  }

  remove(id: string): void {
    if (!this.store.remove(id)) {
      throw new BookmarkRefusal("bookmark not found", 404);
    }
    this.publish();
  }
}
