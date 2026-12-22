import type { Database } from "bun:sqlite";

export function initializeMcpSchema(db: Database): void {
  db.exec(`
    create table if not exists mcp_servers (
      id text primary key,
      name text not null,
      name_key text not null unique,
      enabled integer not null default 1,
      transport text not null,
      config_json text not null,
      config_revision integer not null default 1,
      cached_tools_json text,
      last_checked_at text,
      last_error text,
      sort_order integer not null default 0,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists idx_mcp_servers_sort on mcp_servers (sort_order asc, created_at asc);
    create table if not exists mcp_oauth_state (
      server_id text primary key,
      server_url text not null,
      issuer text,
      discovery_json text,
      client_info_json text,
      tokens_json text,
      expires_at integer,
      refresh_rejected integer not null default 0,
      last_error text,
      updated_at text not null
    );
  `);
  const columns = db.prepare(`pragma table_info(mcp_servers)`).all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === "config_revision")) {
    db.exec(`alter table mcp_servers add column config_revision integer not null default 1`);
  }
}
