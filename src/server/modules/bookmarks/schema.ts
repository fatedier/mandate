import type { Database } from "bun:sqlite";

export function initializeBookmarksSchema(db: Database): void {
  db.exec(`
    create table if not exists bookmarks (
      id           text primary key,
      kind         text not null check (kind in ('reply', 'canvas', 'thread', 'task')),
      target_id    text not null,
      thread_id    text,
      title        text not null,
      custom_title text,
      note         text not null default '',
      excerpt      text not null default '',
      source_label text,
      replied_at   text,
      created_at   text not null,
      unique (kind, target_id)
    )
  `);
  // Online migration for existing databases created before custom_title / note existed.
  const cols = new Set(
    (db.prepare(`pragma table_info(bookmarks)`).all() as Array<{ name: string }>).map((col) => col.name)
  );
  if (!cols.has("custom_title")) {
    db.exec(`alter table bookmarks add column custom_title text`);
  }
  if (!cols.has("note")) {
    db.exec(`alter table bookmarks add column note text not null default ''`);
  }
  // Saved reply Markdown snapshots live 1:1 outside bookmarks so list and SSE
  // queries scan only narrow metadata rows without loading large reply bodies.
  db.exec(`
    create table if not exists bookmark_bodies (
      bookmark_id text primary key not null references bookmarks(id) on delete cascade,
      body        text not null
    )
  `);
  db.exec(`
    create index if not exists idx_bookmarks_created
      on bookmarks(created_at desc, id desc)
  `);
}
