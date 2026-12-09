import type { Database } from "bun:sqlite";

/** A persisted pending idle-compaction clock for one thread. */
export interface IdleClockRow {
  threadId: string;
  candidateKey: string;
  keptAt: number;
  lifetimeMinutes: number;
  systemFingerprint: string;
  toolsFingerprint: string;
}

export interface IdleClockStore {
  loadAll(): IdleClockRow[];
  save(row: IdleClockRow, now: number): void;
  remove(threadId: string): void;
}

interface DbIdleClockRow {
  thread_id: string;
  candidate_key: string;
  kept_at: number;
  lifetime_minutes: number;
  system_fingerprint: string;
  tools_fingerprint: string;
}

/** SQLite-backed persistence for pending IdleCompactor clocks. */
export class SqliteIdleClockStore implements IdleClockStore {
  constructor(private readonly db: Database) {}

  loadAll(): IdleClockRow[] {
    const rows = this.db
      .prepare(
        `select thread_id, candidate_key, kept_at, lifetime_minutes,
                system_fingerprint, tools_fingerprint
         from agent_idle_compaction_clocks`
      )
      .all() as DbIdleClockRow[];
    const out: IdleClockRow[] = [];
    for (const row of rows) {
      if (
        typeof row.thread_id !== "string" || row.thread_id.length === 0
        || typeof row.candidate_key !== "string" || row.candidate_key.length === 0
        || typeof row.kept_at !== "number" || !Number.isFinite(row.kept_at) || row.kept_at < 0
        || typeof row.lifetime_minutes !== "number" || !Number.isFinite(row.lifetime_minutes) || row.lifetime_minutes <= 0
        || typeof row.system_fingerprint !== "string"
        || typeof row.tools_fingerprint !== "string"
      ) {
        continue;
      }
      const lifetimeMinutes = Math.trunc(row.lifetime_minutes);
      if (lifetimeMinutes <= 0) continue;
      out.push({
        threadId: row.thread_id,
        candidateKey: row.candidate_key,
        keptAt: Math.trunc(row.kept_at),
        lifetimeMinutes,
        systemFingerprint: row.system_fingerprint,
        toolsFingerprint: row.tools_fingerprint
      });
    }
    return out;
  }

  save(row: IdleClockRow, now: number): void {
    this.db
      .prepare(
        `insert into agent_idle_compaction_clocks (
           thread_id, candidate_key, kept_at, lifetime_minutes,
           system_fingerprint, tools_fingerprint, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?)
         on conflict (thread_id) do update set
           candidate_key = excluded.candidate_key,
           kept_at = excluded.kept_at,
           lifetime_minutes = excluded.lifetime_minutes,
           system_fingerprint = excluded.system_fingerprint,
           tools_fingerprint = excluded.tools_fingerprint,
           updated_at = excluded.updated_at`
      )
      .run(
        row.threadId,
        row.candidateKey,
        row.keptAt,
        row.lifetimeMinutes,
        row.systemFingerprint,
        row.toolsFingerprint,
        now
      );
  }

  remove(threadId: string): void {
    this.db
      .prepare("delete from agent_idle_compaction_clocks where thread_id = ?")
      .run(threadId);
  }
}
