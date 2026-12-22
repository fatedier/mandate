import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { ACP_CODEX_DEFAULT_CLIENT_NAME, type AcpProviderConfig } from "../../../shared/settings.js";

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
  /** Whether the backend advertised `loadSession` (and Mandate allows resuming
   *  it across idle eviction / restarts). Null on rows written before this field. */
  supportsLoadSession: boolean | null;
  /** Latest measured single-step context size on this exact ACP session, used
   *  to seed silent-compaction detection after `session/load`. */
  lastContextTokens: number | null;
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
  supports_load_session: number | null;
  last_context_tokens: number | null;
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
  const normalizedClientName =
    config.clientName?.trim() && config.clientName.trim() !== ACP_CODEX_DEFAULT_CLIENT_NAME
      ? config.clientName.trim()
      : undefined;
  const payload = JSON.stringify({
    providerName,
    preset: config.preset ?? "custom",
    command: config.command,
    args: config.args,
    ...(sortedEnv ? { env: sortedEnv } : {}),
    appDataDir: config.appDataDir ?? null,
    ...(config.modelProvider ? { modelProvider: config.modelProvider } : {}),
    ...(normalizedClientName ? { clientName: normalizedClientName } : {})
  });
  return `${providerName}:${createHash("sha256").update(payload).digest("hex").slice(0, 16)}`;
}

export class AcpSessionStore {
  constructor(private readonly db: Database) {}

  get(threadId: string): AcpSessionRecord | null {
    const row = this.db
      .prepare(
        `select thread_id, backend_key, acp_session_id, last_synced_seq, synced_digest,
                model_id, thought_level, default_thought_level,
                supports_load_session, last_context_tokens, created_at, updated_at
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
      supportsLoadSession:
        row.supports_load_session === null || row.supports_load_session === undefined
          ? null
          : row.supports_load_session === 1,
      lastContextTokens:
        typeof row.last_context_tokens === "number" && Number.isFinite(row.last_context_tokens) && row.last_context_tokens > 0
          ? Math.floor(row.last_context_tokens)
          : null,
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
    supportsLoadSession?: boolean | null;
    lastContextTokens?: number | null;
  }): void {
    const now = new Date().toISOString();
    const supportsLoad =
      typeof input.supportsLoadSession === "boolean" ? (input.supportsLoadSession ? 1 : 0) : null;
    const lastTokens =
      typeof input.lastContextTokens === "number" && Number.isFinite(input.lastContextTokens) && input.lastContextTokens > 0
        ? Math.floor(input.lastContextTokens)
        : null;
    this.db
      .prepare(
        `insert into agent_acp_sessions (
           thread_id, backend_key, acp_session_id, last_synced_seq, synced_digest,
           model_id, thought_level, default_thought_level,
           supports_load_session, last_context_tokens, created_at, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(thread_id) do update set
           backend_key = excluded.backend_key,
           acp_session_id = excluded.acp_session_id,
           last_synced_seq = excluded.last_synced_seq,
           synced_digest = excluded.synced_digest,
           model_id = excluded.model_id,
           thought_level = excluded.thought_level,
           default_thought_level = excluded.default_thought_level,
           supports_load_session = excluded.supports_load_session,
           last_context_tokens = excluded.last_context_tokens,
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
        supportsLoad,
        lastTokens,
        now,
        now
      );
  }

  updateSyncedSeq(
    threadId: string,
    lastSyncedSeq: number,
    syncedDigest?: string | null,
    lastContextTokens?: number | null
  ): void {
    const tokens =
      typeof lastContextTokens === "number" && Number.isFinite(lastContextTokens) && lastContextTokens > 0
        ? Math.floor(lastContextTokens)
        : null;
    if (lastContextTokens !== undefined) {
      this.db
        .prepare(
          "update agent_acp_sessions set last_synced_seq = ?, synced_digest = ?, last_context_tokens = ?, updated_at = ? where thread_id = ?"
        )
        .run(
          lastSyncedSeq,
          syncedDigest ?? null,
          tokens,
          new Date().toISOString(),
          threadId
        );
      return;
    }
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

  markSupportsLoadSession(threadId: string, supportsLoadSession: boolean): void {
    this.db
      .prepare("update agent_acp_sessions set supports_load_session = ?, updated_at = ? where thread_id = ?")
      .run(supportsLoadSession ? 1 : 0, new Date().toISOString(), threadId);
  }

  updateModel(
    threadId: string,
    modelId: string | null,
    thoughtLevel: string | null,
    defaultThoughtLevel?: string | null
  ): void {
    if (defaultThoughtLevel !== undefined) {
      this.db
        .prepare(
          "update agent_acp_sessions set model_id = ?, thought_level = ?, default_thought_level = ?, updated_at = ? where thread_id = ?"
        )
        .run(modelId, thoughtLevel, defaultThoughtLevel, new Date().toISOString(), threadId);
      return;
    }
    this.db
      .prepare("update agent_acp_sessions set model_id = ?, thought_level = ?, updated_at = ? where thread_id = ?")
      .run(modelId, thoughtLevel, new Date().toISOString(), threadId);
  }

  clear(threadId: string): void {
    this.db.prepare("delete from agent_acp_sessions where thread_id = ?").run(threadId);
  }
}
