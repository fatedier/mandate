import type { Database } from "bun:sqlite";
import type { BookmarkKind } from "../../../shared/api/bookmarks.js";
import { newId } from "../../platform/ids.js";

export interface StoredBookmarkRow {
  id: string;
  kind: BookmarkKind;
  target_id: string;
  thread_id: string | null;
  title: string;
  custom_title: string | null;
  note: string;
  excerpt: string;
  source_label: string | null;
  replied_at: string | null;
  created_at: string;
  has_body: number;
}

export interface StoredBookmarkDetailRow extends StoredBookmarkRow {
  body: string | null;
}

export interface InsertBookmarkInput {
  kind: BookmarkKind;
  targetId: string;
  threadId: string | null;
  title: string;
  customTitle: string | null;
  note: string;
  excerpt: string;
  sourceLabel: string | null;
  repliedAt: string | null;
  body: string | null;
}

export interface UpdateBookmarkPatch {
  customTitle?: string | null;
  note?: string;
}

const LIST_SQL = `
  select b.id, b.kind, b.target_id, b.thread_id, b.title, b.custom_title, b.note,
         b.excerpt, b.source_label, b.replied_at, b.created_at,
         case when bb.bookmark_id is not null then 1 else 0 end as has_body
    from bookmarks b
    left join bookmark_bodies bb on bb.bookmark_id = b.id
   order by b.created_at desc, b.rowid desc
`;

const BY_ID_SQL = `
  select b.id, b.kind, b.target_id, b.thread_id, b.title, b.custom_title, b.note,
         b.excerpt, b.source_label, b.replied_at, b.created_at,
         case when bb.bookmark_id is not null then 1 else 0 end as has_body,
         bb.body as body
    from bookmarks b
    left join bookmark_bodies bb on bb.bookmark_id = b.id
   where b.id = ?
`;

const BY_TARGET_SQL = `
  select b.id, b.kind, b.target_id, b.thread_id, b.title, b.custom_title, b.note,
         b.excerpt, b.source_label, b.replied_at, b.created_at,
         case when bb.bookmark_id is not null then 1 else 0 end as has_body,
         bb.body as body
    from bookmarks b
    left join bookmark_bodies bb on bb.bookmark_id = b.id
   where b.kind = ? and b.target_id = ?
`;

/** SQLite persistence for user bookmarks and reply snapshots. */
export class BookmarksStore {
  constructor(private readonly db: Database) {}

  list(): StoredBookmarkRow[] {
    return this.db.prepare(LIST_SQL).all() as StoredBookmarkRow[];
  }

  getById(id: string): StoredBookmarkDetailRow | null {
    return (this.db.prepare(BY_ID_SQL).get(id) as StoredBookmarkDetailRow | null) ?? null;
  }

  getByTarget(kind: BookmarkKind, targetId: string): StoredBookmarkDetailRow | null {
    return (this.db.prepare(BY_TARGET_SQL).get(kind, targetId) as StoredBookmarkDetailRow | null) ?? null;
  }

  /** Inserts a bookmark idempotently; returns the existing row if (kind, targetId) is already saved. */
  create(input: InsertBookmarkInput): { row: StoredBookmarkDetailRow; created: boolean } {
    const existing = this.getByTarget(input.kind, input.targetId);
    if (existing) return { row: existing, created: false };

    const id = newId("bmk");
    const createdAt = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const inserted = this.db.prepare(
        `insert into bookmarks (id, kind, target_id, thread_id, title, custom_title, note, excerpt, source_label, replied_at, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (kind, target_id) do nothing`
      ).run(
        id,
        input.kind,
        input.targetId,
        input.threadId,
        input.title,
        input.customTitle,
        input.note,
        input.excerpt,
        input.sourceLabel,
        input.repliedAt,
        createdAt
      ).changes > 0;
      if (inserted && input.body !== null) {
        this.db.prepare(
          `insert into bookmark_bodies (bookmark_id, body) values (?, ?)`
        ).run(id, input.body);
      }
      return inserted;
    });

    const created = tx();
    const row = this.getByTarget(input.kind, input.targetId);
    if (!row) throw new Error("bookmark insert failed");
    return { row, created };
  }

  update(id: string, patch: UpdateBookmarkPatch): StoredBookmarkDetailRow | null {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if ("customTitle" in patch) {
      sets.push("custom_title = ?");
      values.push(patch.customTitle ?? null);
    }
    if ("note" in patch) {
      sets.push("note = ?");
      values.push(patch.note ?? "");
    }
    if (sets.length === 0) return this.getById(id);
    values.push(id);
    const changed = this.db.prepare(`update bookmarks set ${sets.join(", ")} where id = ?`).run(...values).changes;
    if (changed === 0) return null;
    return this.getById(id);
  }

  remove(id: string): boolean {
    return this.db.prepare(`delete from bookmarks where id = ?`).run(id).changes > 0;
  }
}
