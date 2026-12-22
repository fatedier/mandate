import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CANVAS_PROJECT_NONE,
  CANVASES_LIST_DEFAULT_LIMIT,
  CANVASES_LIST_MAX_LIMIT,
  type AgentScope,
  type CanvasBrowseItemDto,
  type CanvasBrowseProjectOptionDto,
  type CanvasDocumentDto,
  type CanvasesListResponse,
  type CanvasKind,
  type CanvasListItemDto,
  type CanvasMentionsResponse,
  type CanvasOriginDto,
  type DesignSnapshot
} from "../../../shared/api-contracts.js";
import { canvasSourceFilePath, resourcesRoot, type ResourceOwner } from "../../platform/fs/resources.js";
import { CANVAS_PAGE_MAX_BYTES, CANVAS_TITLE_MAX_CHARS } from "../../../shared/canvas-page.js";
import { readCanvasTitle } from "./canvas-html.js";
import { parseDesignIndex } from "./design-index.js";
import { newId } from "../../platform/ids.js";
import { errorText } from "../../../shared/error-text.js";
import { pinyinMatcher, titleHit } from "../../../shared/title-match.js";
import { untitledFallback } from "../agent/manager-threads.js";
import { match } from "pinyin-pro";

const pinyinMatch = pinyinMatcher(match);

export interface CanvasDocument extends CanvasDocumentDto {
  filePath: string;
}
/** Canvas metadata without reading `canvas_document_bodies` (multi-MB HTML / design JSON). */
export type CanvasMeta = Omit<CanvasDocument, "html" | "design">;
type CanvasListItem = CanvasListItemDto;

interface CreateCanvasInput {
  title: string;
  scope: AgentScope;
  scopeId: string | null;
  threadId: string;
  projectId?: string | null;
  kind?: CanvasKind;
}

interface UpdateCanvasInput {
  id: string;
  title: string;
}

interface RawCanvasDocument {
  id: string;
  title: string;
  kind: string;
  html: string;
  content_revision: number;
  scope: string;
  scope_id: string | null;
  project_id: string | null;
  project_name: string | null;
  project_slug: string | null;
  worker_id: string | null;
  worker_name: string | null;
  worker_slug: string | null;
  file_path: string;
  thread_id: string;
  created_at: string;
  updated_at: string;
}

interface RawCanvasListItem {
  id: string;
  title: string;
  kind: string;
  scope: string;
  scope_id: string | null;
  thread_id: string;
  created_at: string;
  updated_at: string;
  project_id: string | null;
  project_name: string | null;
  project_slug: string | null;
  worker_id: string | null;
  worker_name: string | null;
  worker_slug: string | null;
}

function readKind(value: string): CanvasKind {
  return value === "design" ? "design" : "report";
}

/** A design's published snapshot; one that cannot be read, or is not the
 *  shape a publish writes, is treated as unpublished. */
function readSnapshot(text: string): DesignSnapshot | undefined {
  if (!text) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const snapshot = value as Partial<DesignSnapshot> | null;
  const index = snapshot?.index;
  const ok = typeof snapshot === "object" && snapshot !== null &&
    typeof snapshot.artboards === "object" && snapshot.artboards !== null && !Array.isArray(snapshot.artboards) &&
    typeof index === "object" && index !== null &&
    Array.isArray(index.boards) && index.boards.length > 0 &&
    Array.isArray(index.pages) && index.pages.length > 0 && Array.isArray(index.notes) &&
    typeof index.launch === "object" && index.launch !== null &&
    (index.launch.view === "canvas" || index.launch.view === "focused");
  return ok ? (snapshot as DesignSnapshot) : undefined;
}

type RawCanvasMeta = Omit<RawCanvasDocument, "html">;

function toCanvasMeta(row: RawCanvasMeta): CanvasMeta {
  return {
    id: row.id,
    title: row.title,
    kind: readKind(row.kind),
    contentRevision: row.content_revision,
    scope: row.scope as AgentScope,
    scopeId: row.scope_id,
    projectId: row.project_id,
    projectName: row.project_name,
    projectSlug: row.project_slug,
    workerId: row.worker_id,
    workerName: row.worker_name,
    workerSlug: row.worker_slug,
    filePath: row.file_path,
    threadId: row.thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function toCanvas(row: RawCanvasDocument): CanvasDocument {
  const meta = toCanvasMeta(row);
  const design = meta.kind === "design" ? readSnapshot(row.html) : undefined;
  return {
    ...meta,
    html: meta.kind === "design" ? "" : row.html,
    ...(design ? { design } : {})
  };
}

interface RawCanvasBrowseItem extends RawCanvasListItem {
  worker_owner_thread_id: string | null;
  worker_owner_thread_exists: string | null;
  thread_exists: string | null;
  thread_scope: string | null;
  thread_title: string | null;
  thread_archived_at: string | null;
}

function toBrowseOrigin(
  row: RawCanvasBrowseItem,
  resolvedThreadTitle: string | null
): { origin: CanvasOriginDto | null; originPath: string | null } {
  if (row.scope === "worker" && row.worker_id && row.worker_name) {
    const ownerThreadId = row.worker_owner_thread_exists;
    return {
      origin: { kind: "worker", name: row.worker_name },
      originPath: ownerThreadId
        ? `/threads/${encodeURIComponent(ownerThreadId)}?worker=${encodeURIComponent(row.worker_id)}&tab=canvases`
        : null
    };
  }
  if (row.thread_scope === "personal") {
    return { origin: { kind: "agent" }, originPath: "/agent" };
  }
  if (row.thread_exists && row.thread_scope === "side_chat") {
    return {
      origin: { kind: "thread", name: resolvedThreadTitle || "Side chat" },
      originPath: row.thread_archived_at ? null : `/agent/side-chats/${encodeURIComponent(row.thread_exists)}`
    };
  }
  if (row.thread_exists && row.thread_scope === "manager") {
    return {
      origin: { kind: "thread", name: resolvedThreadTitle || "New thread" },
      originPath: `/threads/${encodeURIComponent(row.thread_exists)}`
    };
  }
  return { origin: null, originPath: null };
}

function matchBrowseRank(
  row: RawCanvasBrowseItem,
  resolvedThreadTitle: string | null,
  query: string,
  tokens: readonly string[]
): number | null {
  const wholeTitle = titleHit(row.title, query, pinyinMatch);
  if (wholeTitle) return wholeTitle.rank;
  if (tokens.length > 1) {
    let worst = 0;
    let allMatched = true;
    for (const token of tokens) {
      const hit = titleHit(row.title, token, pinyinMatch);
      if (!hit) { allMatched = false; break; }
      if (hit.rank > worst) worst = hit.rank;
    }
    if (allMatched) return 10 + worst;
  }
  const haystack = [
    row.title,
    row.project_name,
    row.worker_name,
    resolvedThreadTitle,
    row.thread_scope === "personal" ? "Personal agent" : null
  ].filter(Boolean).join(" ");
  if (!haystack) return null;
  const wholeMeta = titleHit(haystack, query, pinyinMatch);
  if (wholeMeta) return 20 + wholeMeta.rank;
  if (tokens.length > 1) {
    let worst = 0;
    for (const token of tokens) {
      const hit = titleHit(haystack, token, pinyinMatch);
      if (!hit) return null;
      if (hit.rank > worst) worst = hit.rank;
    }
    return 30 + worst;
  }
  return null;
}

function toCanvasListItem(row: RawCanvasListItem): CanvasListItem {
  return {
    id: row.id,
    title: row.title,
    kind: readKind(row.kind),
    scope: row.scope as AgentScope,
    scopeId: row.scope_id,
    threadId: row.thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    projectId: row.project_id,
    projectName: row.project_name,
    projectSlug: row.project_slug,
    workerId: row.worker_id,
    workerName: row.worker_name,
    workerSlug: row.worker_slug
  };
}

export class CanvasStore {
  constructor(private readonly db: Database, private readonly dataDir: string) {}

  create(input: CreateCanvasInput): CanvasDocument {
    const id = newId("cnv");
    const now = new Date().toISOString();
    const projectId = input.projectId ?? null;
    const kind = input.kind ?? "report";
    const filePath = canvasSourceFilePath({
      canvasId: id,
      owner: resourceOwner(projectId),
      fileName: kind === "design" ? "canvas.json" : "index.html",
      dataDir: this.dataDir
    });
    ensureCanvasSourceDir(filePath);
    this.db.transaction(() => {
      this.db.prepare(`
        insert into canvas_documents
          (id, title, scope, scope_id, project_id, file_path, thread_id, created_at, updated_at, kind)
        values
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.title,
        input.scope,
        input.scopeId,
        projectId,
        filePath,
        input.threadId,
        now,
        now,
        kind
      );
      this.db.prepare(`
        insert into canvas_document_bodies (document_id, html) values (?, ?)
      `).run(id, "");
    })();
    return this.getById(id)!;
  }

  getById(id: string): CanvasDocument | null {
    const row = this.db.prepare(`
      ${canvasDetailSelectSql}
      where c.id = ?
    `).get(id) as RawCanvasDocument | undefined;
    return row ? toCanvas(row) : null;
  }

  /** Metadata-only lookup that skips `canvas_document_bodies` and snapshot JSON parsing. */
  getMetaById(id: string): CanvasMeta | null {
    const row = this.db.prepare(`
      ${canvasMetaSelectSql}
      where c.id = ?
    `).get(id) as RawCanvasMeta | undefined;
    return row ? toCanvasMeta(row) : null;
  }

  /** The names of those of these canvases that are there. */
  titlesOf(ids: readonly string[]): Array<{ id: string; title: string; kind: CanvasKind }> {
    if (ids.length === 0) return [];
    const rows = this.db.prepare(`select id, title, kind from canvas_documents where id in (${ids.map(() => "?").join(", ")})`)
      .all(...ids) as Array<{ id: string; title: string; kind: string }>;
    return rows.map((row) => ({ id: row.id, title: row.title, kind: readKind(row.kind) }));
  }

  /** Every canvas, newest first, at most `limit` of them: Personal agent's page
   *  lists them. */
  listAll(limit: number): CanvasListItem[] {
    const rows = this.db
      .prepare(`${canvasListSelectSql} ${canvasListOrderSql} limit ?`)
      .all(limit) as RawCanvasListItem[];
    return rows.map(toCanvasListItem);
  }

  /** Paginated browse & search for Desk → Canvases over metadata rows only
   *  (never touching `canvas_document_bodies`). Supports English/Chinese/pinyin
   *  multi-token search across title, project, worker, and source thread. */
  browse(opts: {
    query?: string;
    kind?: CanvasKind;
    projectId?: string;
    limit?: number;
    offset?: number;
  } = {}): CanvasesListResponse {
    const query = (opts.query ?? "").trim();
    const projectId = (opts.projectId ?? "").trim();
    const kind = opts.kind;
    const limit = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0
      ? Math.min(opts.limit!, CANVASES_LIST_MAX_LIMIT)
      : CANVASES_LIST_DEFAULT_LIMIT;
    const offset = Number.isInteger(opts.offset) && (opts.offset ?? 0) > 0 ? opts.offset! : 0;

    const allRows = this.db
      .prepare(`${canvasBrowseSelectSql} ${canvasListOrderSql}`)
      .all() as RawCanvasBrowseItem[];

    // Resolve displayed titles for untitled manager/side-chat threads from their
    // first user message (respecting side-chat fork boundaries) so labels and
    // search match threadDisplayTitle() and SideChatService.dto().
    const derivedThreadTitles = this.resolveUntitledThreadTitles(allRows);
    const threadTitleOf = (row: RawCanvasBrowseItem): string | null => {
      const stored = row.thread_title?.trim();
      if (stored) return stored;
      if (!row.thread_exists) return null;
      return derivedThreadTitles.get(row.thread_exists) ?? null;
    };

    // Build project filter options across all canvases (stable regardless of active project pick).
    const projectMap = new Map<string, CanvasBrowseProjectOptionDto>();
    let unscopedCount = 0;
    for (const row of allRows) {
      if (row.project_id) {
        const existing = projectMap.get(row.project_id);
        if (existing) existing.count += 1;
        else projectMap.set(row.project_id, { id: row.project_id, name: row.project_name || row.project_id, count: 1 });
      } else {
        unscopedCount += 1;
      }
    }
    const projects = [...projectMap.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    let matched: RawCanvasBrowseItem[];
    if (query) {
      const tokens = query.split(/\s+/).filter(Boolean);
      const ranked: Array<{ row: RawCanvasBrowseItem; rank: number }> = [];
      for (const row of allRows) {
        const rank = matchBrowseRank(row, threadTitleOf(row), query, tokens);
        if (rank !== null) ranked.push({ row, rank });
      }
      // Stable sort: within the same rank, newest-first order from SQL is preserved.
      ranked.sort((a, b) => a.rank - b.rank);
      matched = ranked.map((entry) => entry.row);
    } else {
      matched = allRows;
    }

    if (projectId === CANVAS_PROJECT_NONE) {
      matched = matched.filter((row) => row.project_id === null);
    } else if (projectId) {
      matched = matched.filter((row) => row.project_id === projectId);
    }

    let reportCount = 0;
    let designCount = 0;
    for (const row of matched) {
      if (readKind(row.kind) === "design") designCount += 1;
      else reportCount += 1;
    }
    const counts = { all: matched.length, report: reportCount, design: designCount };

    const kindFiltered = kind ? matched.filter((row) => readKind(row.kind) === kind) : matched;
    const pageRows = kindFiltered.slice(offset, offset + limit);
    const canvases: CanvasBrowseItemDto[] = pageRows.map((row) => ({
      ...toCanvasListItem(row),
      ...toBrowseOrigin(row, threadTitleOf(row))
    }));

    return {
      canvases,
      total: kindFiltered.length,
      counts,
      projects,
      unscopedCount
    };
  }

  private resolveUntitledThreadTitles(rows: readonly RawCanvasBrowseItem[]): Map<string, string | null> {
    const resolved = new Map<string, string | null>();
    const toLookup = new Map<string, "manager" | "side_chat">();
    for (const row of rows) {
      if (
        row.thread_exists &&
        !row.thread_title?.trim() &&
        (row.thread_scope === "manager" || row.thread_scope === "side_chat") &&
        !(row.scope === "worker" && row.worker_id && row.worker_name)
      ) {
        toLookup.set(row.thread_exists, row.thread_scope);
      }
    }
    if (toLookup.size === 0) return resolved;

    const boundaryStmt = this.db.prepare(
      `select min(seq) as seq from agent_messages where thread_id = ? and source = 'side-chat-boundary'`
    );
    const firstUserStmt = this.db.prepare(
      `select json_extract(content, '$.text') as text from agent_messages indexed by idx_agent_messages_person
        where thread_id = ? and role = 'user' and source in ('user', 'voice') and source = 'user' and seq > ?
        order by seq asc limit 1`
    );
    for (const [threadId, scope] of toLookup) {
      const afterSeq = scope === "side_chat"
        ? ((boundaryStmt.get(threadId) as { seq: number | null } | undefined)?.seq ?? 0)
        : -1;
      const msg = firstUserStmt.get(threadId, afterSeq) as { text: string | null } | undefined;
      const firstLine = (msg?.text ?? "").split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? null;
      resolved.set(threadId, untitledFallback(firstLine));
    }
    return resolved;
  }

  /** Canvases whose titles answer `query` (titleHit: holding it, in any
   *  case, or for a Chinese title its pinyin), the ones holding it first,
   *  each part newest first; at most `limit`, and how many answer: what the
   *  composer's @ offers, with where each came from. Matched in memory over
   *  the titles (a few thousand take a few ms). */
  searchForMention(query: string, limit: number): CanvasMentionsResponse {
    const titles = this.db.prepare(`select c.id, c.title from canvas_documents c ${canvasListOrderSql}`).all() as Array<{ id: string; title: string }>;
    const tokens = query.trim().split(/\s+/).filter(Boolean);
    const hits = titles.flatMap((row) => {
      const whole = titleHit(row.title, query, pinyinMatch);
      if (whole) return [{ id: row.id, rank: whole.rank }];
      if (tokens.length > 1) {
        let worst = 0;
        for (const token of tokens) {
          const hit = titleHit(row.title, token, pinyinMatch);
          if (!hit) return [];
          if (hit.rank > worst) worst = hit.rank;
        }
        return [{ id: row.id, rank: 10 + worst }];
      }
      return [];
    });
    // Stable: within a rank, newest first as read.
    hits.sort((a, b) => a.rank - b.rank);
    const ids = hits.slice(0, limit).map((hit) => hit.id);
    const rows = ids.length === 0 ? [] : this.db.prepare(`
      select c.id, c.title, c.kind, c.scope, c.updated_at, wk.name as worker_name, t.scope as thread_scope, t.title as thread_title
      from canvas_documents c
      left join workers wk on c.scope = 'worker' and c.scope_id = wk.id
      left join agent_threads t on t.id = c.thread_id
      where c.id in (${ids.map(() => "?").join(", ")})
    `).all(...ids) as Array<{ id: string; title: string; kind: string; scope: string; updated_at: string; worker_name: string | null; thread_scope: string | null; thread_title: string | null }>;
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      total: hits.length,
      canvases: ids.flatMap((id) => {
        const row = byId.get(id);
        if (!row) return [];
        return [{
          id: row.id,
          title: row.title,
          kind: readKind(row.kind),
          updatedAt: row.updated_at,
          origin: row.scope === "worker" && row.worker_name ? { kind: "worker", name: row.worker_name }
            : row.thread_scope === "personal" ? { kind: "agent" }
            : row.thread_title ? { kind: "thread", name: row.thread_title }
            : null
        }];
      })
    };
  }

  /** All canvases scoped to a worker, newest first. Unpaginated — a worker
   *  accumulates few canvases (one bound dashboard + occasional artifacts). */
  listForWorker(workerId: string): CanvasListItem[] {
    const rows = this.db
      .prepare(`${canvasListSelectSql} where c.scope = 'worker' and c.scope_id = ? ${canvasListOrderSql}`)
      .all(workerId) as RawCanvasListItem[];
    return rows.map(toCanvasListItem);
  }

  /** A manager thread's canvases, newest first: the ones it wrote, and those
   *  of the workers named (the thread's own, active and archived). */
  listForThread(threadId: string, workerIds: readonly string[]): CanvasListItem[] {
    const workers = workerIds.length > 0
      ? ` or (c.scope = 'worker' and c.scope_id in (${workerIds.map(() => "?").join(",")}))`
      : "";
    const rows = this.db
      .prepare(`${canvasListSelectSql} where (c.scope = 'manager' and c.thread_id = ?)${workers} ${canvasListOrderSql}`)
      .all(threadId, ...workerIds) as RawCanvasListItem[];
    return rows.map(toCanvasListItem);
  }

  /** The newest `limit` canvases of a project, and how many it has: a
   *  project's page shows a few and counts them all. A canvas's project is
   *  the one every list names: its own, else its worker's. */
  listForProject(projectId: string, limit: number): { canvases: CanvasListItem[]; total: number } {
    const rows = this.db
      .prepare(`${canvasListSelectSql} where coalesce(cp.id, p.id) = ? ${canvasListOrderSql} limit ?`)
      .all(projectId, limit) as RawCanvasListItem[];
    const { total } = this.db
      .prepare(`select count(*) as total from (${canvasListSelectSql}) where project_id = ?`)
      .get(projectId) as { total: number };
    return { canvases: rows.map(toCanvasListItem), total };
  }

  /** Deletes a canvas for good: its own folder first, then its row, so a
   *  folder that cannot be removed leaves the canvas to try again (the error
   *  says why). A file kept anywhere but the canvas's own folder is left
   *  alone. Returns what was deleted, or null when there was no such canvas. */
  delete(id: string): CanvasMeta | null {
    const canvas = this.getMetaById(id);
    if (!canvas) return null;
    const folder = this.ownFolder(id, canvas.filePath);
    if (folder) {
      try {
        fs.rmSync(folder, { recursive: true, force: true });
      } catch (err) {
        throw new Error(`could not remove the canvas's files: ${errorText(err)}`);
      }
    }
    this.db.transaction(() => {
      this.db.prepare(`delete from canvas_document_bodies where document_id = ?`).run(id);
      this.db.prepare(`delete from canvas_documents where id = ?`).run(id);
    })();
    return canvas;
  }

  /** The folder a canvas's source file sits in, when it is that canvas's own —
   *  `<resources>/<owner>/canvases/<id>`, whichever owner it was made under —
   *  and nothing on the way to it is a symlink: its real path must be the
   *  lexical one, rebased on the real resources root. Else null, and no file
   *  is touched. */
  private ownFolder(id: string, filePath: string): string | null {
    const folder = path.dirname(path.resolve(filePath));
    const ownName = path.basename(path.dirname(canvasSourceFilePath({ canvasId: id, owner: { kind: "global" }, dataDir: this.dataDir })));
    if (path.basename(folder) !== ownName || path.basename(path.dirname(folder)) !== "canvases") return null;
    const root = path.resolve(resourcesRoot(this.dataDir));
    const relative = path.relative(root, folder);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    try {
      return fs.realpathSync(folder) === path.join(fs.realpathSync(root), relative) ? folder : null;
    } catch (err) {
      // Only a folder that is not there needs no removing: any other failure
      // (a folder that cannot be searched) keeps the canvas, to try again.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(`could not remove the canvas's files: ${errorText(err)}`);
    }
  }

  update(input: UpdateCanvasInput): CanvasDocument | null {
    const existing = this.getMetaById(input.id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.prepare(`
      update canvas_documents
      set title = ?, updated_at = ?
      where id = ?
    `).run(
      input.title,
      now,
      input.id
    );
    return this.getById(input.id);
  }

  /** Reads the canvas's source file into the html column, takes the title
   *  from its <title>, and bumps updated_at and the revision. Refuses a page
   *  over 16 MB. */
  publishSource(id: string): { canvas?: CanvasDocument; error?: string; warnings?: string[] } {
    const existing = this.getMetaById(id);
    if (!existing) return { error: "canvas not found" };
    if (existing.kind === "design") return this.publishDesign(existing, existing.filePath);
    let content: string;
    let bytes: number;
    try {
      // Sized on disk first: an oversized page is refused without reading it.
      bytes = fs.statSync(existing.filePath).size;
      content = bytes > CANVAS_PAGE_MAX_BYTES ? "" : fs.readFileSync(existing.filePath, "utf8");
    } catch (err) {
      const message = errorText(err);
      return { error: `canvas source file could not be read: ${message}` };
    }
    if (bytes > CANVAS_PAGE_MAX_BYTES) {
      const mb = (bytes / 1024 / 1024).toFixed(1);
      return {
        error: `The page is ${mb} MB, over the 16 MB limit. Move images and other large files next to index.html and reference them by relative path; files there don't count.`
      };
    }
    // The page's <title> names it; the create-time title
    // is the fallback for a page without one.
    const title = readCanvasTitle(content) ?? existing.title;
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`
        update canvas_documents
        set title = ?, updated_at = ?, content_revision = content_revision + 1
        where id = ?
      `).run(title, now, id);
      this.db.prepare(`
        insert into canvas_document_bodies (document_id, html) values (?, ?)
        on conflict(document_id) do update set html = excluded.html
      `).run(id, content);
    })();
    return { canvas: this.getById(id)! };
  }

  /** A design's publish: canvas.json and every artboard it
   *  lists become one snapshot. Sized on disk before anything is read. */
  private publishDesign(existing: CanvasMeta, indexPath: string): { canvas?: CanvasDocument; error?: string; warnings?: string[] } {
    // Real paths: the path rule keeps a name inside the folder, but a symlink
    // (canvas.json, an artboard, or a folder on the way) could still lead out of it.
    let folder: string;
    let indexText: string;
    try {
      folder = fs.realpathSync(path.dirname(indexPath));
      const indexFile = fs.realpathSync(indexPath);
      if (!indexFile.startsWith(folder + path.sep)) return { error: "canvas.json is outside the canvas folder." };
      // A folder or a named pipe is not read (a pipe would block the publish).
      const indexStat = fs.statSync(indexFile);
      if (!indexStat.isFile()) return { error: "canvas.json is not a file." };
      if (indexStat.size > CANVAS_PAGE_MAX_BYTES) {
        return { error: `canvas.json is ${(indexStat.size / 1024 / 1024).toFixed(1)} MB, over the 16 MB limit for a whole design. Keep the index to its boards, pages and notes.` };
      }
      indexText = fs.readFileSync(indexFile, "utf8");
    } catch {
      return { error: `No canvas.json yet: write the index at ${indexPath}, then publish.` };
    }
    const parsed = parseDesignIndex(indexText);
    if ("error" in parsed) return { error: parsed.error };
    let total = Buffer.byteLength(indexText, "utf8");
    const files: Array<{ path: string; file: string }> = [];
    for (const board of parsed.index.boards) {
      let file: string;
      let stat: fs.Stats;
      try {
        file = fs.realpathSync(path.join(folder, board.path));
        stat = fs.statSync(file);
      } catch {
        return { error: `"${board.path}" is listed in canvas.json but not found next to it.` };
      }
      if (!file.startsWith(folder + path.sep)) return { error: `"${board.path}" is outside the canvas folder.` };
      if (!stat.isFile()) return { error: `"${board.path}" is not a file.` };
      total += stat.size;
      files.push({ path: board.path, file });
    }
    if (total > CANVAS_PAGE_MAX_BYTES) {
      const mb = (total / 1024 / 1024).toFixed(1);
      return {
        error: `The design is ${mb} MB across canvas.json and its artboards, over the 16 MB limit. Move images and other large files next to the artboards and reference them by relative path; files there don't count.`
      };
    }
    const artboards: Record<string, string> = {};
    try {
      for (const { path: boardPath, file } of files) artboards[boardPath] = fs.readFileSync(file, "utf8");
    } catch (err) {
      return { error: `An artboard could not be read: ${errorText(err)}` };
    }
    const snapshot: DesignSnapshot = { index: parsed.index, artboards };
    const title = parsed.index.title ? [...parsed.index.title].slice(0, CANVAS_TITLE_MAX_CHARS).join("") : existing.title;
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`
        update canvas_documents
        set title = ?, updated_at = ?, content_revision = content_revision + 1
        where id = ?
      `).run(title, now, existing.id);
      this.db.prepare(`
        insert into canvas_document_bodies (document_id, html) values (?, ?)
        on conflict(document_id) do update set html = excluded.html
      `).run(existing.id, JSON.stringify(snapshot));
    })();
    return { canvas: this.getById(existing.id)!, warnings: parsed.warnings };
  }

  /**
   * The source file's current text, or why it cannot be read.
   *
   * Separate from `publishSource` because the outline and the removal both work
   * on the source rather than the rendered copy: publishing reads this file, so
   * anything that edited only the stored HTML would have its change undone by
   * the next publish.
   */
  readSource(id: string): { content?: string; error?: string } {
    const existing = this.getMetaById(id);
    if (!existing) return { error: "canvas not found" };
    try {
      return { content: fs.readFileSync(existing.filePath, "utf8") };
    } catch (err) {
      const message = errorText(err);
      return { error: `canvas source file could not be read: ${message}` };
    }
  }

  writeSource(id: string, content: string): { error?: string } {
    const existing = this.getMetaById(id);
    if (!existing) return { error: "canvas not found" };
    try {
      fs.writeFileSync(existing.filePath, content, "utf8");
      return {};
    } catch (err) {
      const message = errorText(err);
      return { error: `canvas source file could not be written: ${message}` };
    }
  }
}

function resourceOwner(projectId: string | null): ResourceOwner {
  return projectId ? { kind: "project", projectId } : { kind: "global" };
}

function ensureCanvasSourceDir(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
}

const canvasListSelectSql = `
  select
    c.id,
    c.title,
    c.kind,
    c.scope,
    c.scope_id,
    c.thread_id,
    c.created_at,
    c.updated_at,
    coalesce(cp.id, p.id) as project_id,
    coalesce(cp.name, p.name) as project_name,
    coalesce(cp.tmux_session_name, p.tmux_session_name) as project_slug,
    wk.id as worker_id,
    wk.name as worker_name,
    wk.tmux_window_name as worker_slug
  from canvas_documents c
  left join workers wk
    on c.scope = 'worker' and c.scope_id = wk.id
  left join projects p
    on wk.project_id = p.id
  left join projects cp
    on c.project_id = cp.id
`;

const canvasBrowseSelectSql = `
  select
    c.id,
    c.title,
    c.kind,
    c.scope,
    c.scope_id,
    c.thread_id,
    c.created_at,
    c.updated_at,
    coalesce(cp.id, p.id) as project_id,
    coalesce(cp.name, p.name) as project_name,
    coalesce(cp.tmux_session_name, p.tmux_session_name) as project_slug,
    wk.id as worker_id,
    wk.name as worker_name,
    wk.tmux_window_name as worker_slug,
    wk.owner_thread_id as worker_owner_thread_id,
    wt.id as worker_owner_thread_exists,
    t.id as thread_exists,
    t.scope as thread_scope,
    t.title as thread_title,
    t.archived_at as thread_archived_at
  from canvas_documents c
  left join workers wk
    on c.scope = 'worker' and c.scope_id = wk.id
  left join agent_threads wt
    on wt.id = wk.owner_thread_id
  left join projects p
    on wk.project_id = p.id
  left join projects cp
    on c.project_id = cp.id
  left join agent_threads t
    on t.id = c.thread_id
`;

const canvasMetaSelectSql = `
  select
    c.id,
    c.title,
    c.kind,
    c.content_revision,
    c.scope,
    c.scope_id,
    coalesce(cp.id, p.id) as project_id,
    coalesce(cp.name, p.name) as project_name,
    coalesce(cp.tmux_session_name, p.tmux_session_name) as project_slug,
    wk.id as worker_id,
    wk.name as worker_name,
    wk.tmux_window_name as worker_slug,
    c.file_path,
    c.thread_id,
    c.created_at,
    c.updated_at
  from canvas_documents c
  left join workers wk
    on c.scope = 'worker' and c.scope_id = wk.id
  left join projects p
    on wk.project_id = p.id
  left join projects cp
    on c.project_id = cp.id
`;

const canvasDetailSelectSql = `
  select
    c.id,
    c.title,
    c.kind,
    coalesce(cb.html, '') as html,
    c.content_revision,
    c.scope,
    c.scope_id,
    coalesce(cp.id, p.id) as project_id,
    coalesce(cp.name, p.name) as project_name,
    coalesce(cp.tmux_session_name, p.tmux_session_name) as project_slug,
    wk.id as worker_id,
    wk.name as worker_name,
    wk.tmux_window_name as worker_slug,
    c.file_path,
    c.thread_id,
    c.created_at,
    c.updated_at
  from canvas_documents c
  left join canvas_document_bodies cb
    on cb.document_id = c.id
  left join workers wk
    on c.scope = 'worker' and c.scope_id = wk.id
  left join projects p
    on wk.project_id = p.id
  left join projects cp
    on c.project_id = cp.id
`;

const canvasListOrderSql = "order by c.updated_at desc, c.id desc";
