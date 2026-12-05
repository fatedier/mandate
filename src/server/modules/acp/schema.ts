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
      created_at            text not null,
      updated_at            text not null
    ) without rowid
  `);
}
