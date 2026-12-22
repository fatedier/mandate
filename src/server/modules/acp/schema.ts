import type { Database } from "bun:sqlite";

/** Persistent mapping from a Mandate thread to its active external ACP session
 *  and the highest `agent_messages.seq` already synced into that session. */
export function initializeAcpSchema(db: Database): void {
  db.exec(`
    create table if not exists agent_acp_sessions (
      thread_id             text primary key,
      backend_key           text not null,
      acp_session_id        text not null,
      last_synced_seq       integer not null default 0,
      synced_digest         text,
      model_id              text,
      thought_level         text,
      default_thought_level text,
      supports_load_session integer,
      last_context_tokens   integer,
      created_at            text not null,
      updated_at            text not null
    ) without rowid
  `);
  const cols = new Set(
    (db.prepare("pragma table_info(agent_acp_sessions)").all() as Array<{ name: string }>).map((col) => col.name)
  );
  if (!cols.has("supports_load_session")) {
    db.exec("alter table agent_acp_sessions add column supports_load_session integer");
  }
  if (!cols.has("last_context_tokens")) {
    db.exec("alter table agent_acp_sessions add column last_context_tokens integer");
  }
}
