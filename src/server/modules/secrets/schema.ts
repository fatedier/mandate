import type { Database } from "bun:sqlite";

/** What Mandate keeps about the user's secrets besides their files: each
 *  one's line of what it is for, and the requests agents made for them. The
 *  values live only in their files (secret-store.ts). No CHECK constraints:
 *  SQLite cannot alter one later, and the services are the only writers. */
export function initializeSecretsSchema(db: Database): void {
  db.exec(`
    create table if not exists secrets (
      name        text primary key,
      purpose     text not null default '',
      created_at  text not null,
      updated_at  text not null
    ) without rowid
  `);
  db.exec(`
    create table if not exists secret_requests (
      id          text primary key,
      thread_id   text not null references agent_threads(id) on delete cascade,
      name        text not null,
      purpose     text not null,
      reason      text not null,
      status      text not null,
      created_at  text not null,
      settled_at  text
    )
  `);
  db.exec(`create index if not exists idx_secret_requests_thread on secret_requests (thread_id, status)`);
}
