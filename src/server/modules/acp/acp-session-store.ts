import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { AcpProviderConfig } from "../../../shared/settings.js";

export interface AcpSessionRecord {
  threadId: string;
  backendKey: string;
  acpSessionId: string;
  lastSyncedSeq: number;
  /** Digest of non-system active message IDs up through `lastSyncedSeq`,
   *  used to detect transcript deletions that invalidate the external ACP session. */
  syncedDigest: string | null;
  modelId: string | null;
  thoughtLevel: string | null;
  defaultThoughtLevel: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AcpSessionRow {
  thread_id: string;
  backend_key: string;
  acp_session_id: string;
  last_synced_seq: number;
  synced_digest: string | null;
  model_id: string | null;
  thought_level: string | null;
  default_thought_level: string | null;
  created_at: string;
  updated_at: string;
}

/** Stable identity of an ACP backend process configuration: changing the
 *  provider name, executable, arguments, env, or isolated app-data-dir yields
 *  a distinct key so stale ACP sessions are never reused across backends. */
export function acpBackendKey(providerName: string, config: AcpProviderConfig): string {
  const sortedEnv = config.env && Object.keys(config.env).length > 0
    ? Object.fromEntries(Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)))
    : undefined;
  const payload = JSON.stringify({
    providerName,
    preset: config.preset ?? "custom",
    command: config.command,
    args: config.args,
    ...(sortedEnv ? { env: sortedEnv } : {}),
    appDataDir: config.appDataDir ?? null,
    ...(config.modelProvider ? { modelProvider: config.modelProvider } : {})
  });
  return `${providerName}:${createHash("sha256").update(payload).digest("hex").slice(0, 16)}`;
}

export class AcpSessionStore {
  constructor(private readonly db: Database) {}

  get(threadId: string): AcpSessionRecord | null {
    const row = this.db
      .prepare(
        `select thread_id, backend_key, acp_session_id, last_synced_seq, synced_digest,
                model_id, thought_level, default_thought_level, created_at, updated_at
         from agent_acp_sessions where thread_id = ?`
      )
      .get(threadId) as AcpSessionRow | null;
    if (!row) return null;
    return {
      threadId: row.thread_id,
      backendKey: row.backend_key,
      acpSessionId: row.acp_session_id,
      lastSyncedSeq: row.last_synced_seq,
      syncedDigest: row.synced_digest,
      modelId: row.model_id,
      thoughtLevel: row.thought_level,
      defaultThoughtLevel: row.default_thought_level,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  upsert(input: {
    threadId: string;
    backendKey: string;
    acpSessionId: string;
    lastSyncedSeq: number;
    syncedDigest?: string | null;
    modelId?: string | null;
    thoughtLevel?: string | null;
    defaultThoughtLevel?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `insert into agent_acp_sessions (
           thread_id, backend_key, acp_session_id, last_synced_seq, synced_digest,
           model_id, thought_level, default_thought_level, created_at, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(thread_id) do update set
           backend_key = excluded.backend_key,
           acp_session_id = excluded.acp_session_id,
           last_synced_seq = excluded.last_synced_seq,
           synced_digest = excluded.synced_digest,
           model_id = excluded.model_id,
           thought_level = excluded.thought_level,
           default_thought_level = excluded.default_thought_level,
           updated_at = excluded.updated_at`
      )
      .run(
        input.threadId,
        input.backendKey,
        input.acpSessionId,
        input.lastSyncedSeq,
        input.syncedDigest ?? null,
        input.modelId ?? null,
        input.thoughtLevel ?? null,
        input.defaultThoughtLevel ?? null,
        now,
        now
      );
  }

  updateSyncedSeq(
    threadId: string,
    lastSyncedSeq: number,
    syncedDigest?: string | null
  ): void {
    this.db
      .prepare(
        "update agent_acp_sessions set last_synced_seq = ?, synced_digest = ?, updated_at = ? where thread_id = ?"
      )
      .run(
        lastSyncedSeq,
        syncedDigest ?? null,
        new Date().toISOString(),
        threadId
      );
  }

  updateModel(threadId: string, modelId: string | null, thoughtLevel: string | null): void {
    this.db
      .prepare("update agent_acp_sessions set model_id = ?, thought_level = ?, updated_at = ? where thread_id = ?")
      .run(modelId, thoughtLevel, new Date().toISOString(), threadId);
  }

  clear(threadId: string): void {
    this.db.prepare("delete from agent_acp_sessions where thread_id = ?").run(threadId);
  }
}
