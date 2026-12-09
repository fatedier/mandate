import type { Database } from "bun:sqlite";

/** Voice calls and their per-call transcript/activity entries. */
export function initializeVoiceSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      id TEXT PRIMARY KEY,
      activation_id TEXT,
      personal_thread_id TEXT NOT NULL,
      protocol TEXT NOT NULL,
      model TEXT NOT NULL,
      voice TEXT NOT NULL,
      status TEXT NOT NULL,
      end_reason TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      usage_seconds REAL,
      summary TEXT,
      transcript_file TEXT,
      summary_message_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_voice_calls_active
      ON voice_calls(started_at) WHERE status = 'active';

    CREATE INDEX IF NOT EXISTS idx_voice_calls_activation
      ON voice_calls(activation_id, started_at) WHERE activation_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS voice_call_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id TEXT NOT NULL REFERENCES voice_calls(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      meta_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_voice_call_entries_call_seq
      ON voice_call_entries(call_id, seq);
  `);
}
