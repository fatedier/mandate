import type { Database } from "bun:sqlite";
import type {
  VoiceCallDetailResponse,
  VoiceCallDto,
  VoiceCallEntryDto,
  VoiceCallEntryKind,
  VoiceCallStatus
} from "../../../shared/api/voice.js";
import { newId } from "../../platform/ids.js";
import { nowIso } from "../../platform/time/time.js";
import { initializeVoiceSchema } from "./schema.js";

export interface VoiceDialogueTurn {
  role: "user" | "assistant";
  text: string;
}

export interface CreateVoiceCallInput {
  id?: string;
  activationId: string | null;
  personalThreadId: string;
  model: string;
  voice: string;
  startedAt?: string;
}

export interface AppendVoiceCallEntryInput {
  kind: VoiceCallEntryKind;
  text: string;
  meta?: Record<string, unknown> | null;
  createdAt?: string;
}

export interface FinalizeVoiceCallInput {
  status: VoiceCallStatus;
  endReason: string | null;
  durationMs: number;
  usageSeconds?: number | null;
  summary?: string | null;
  transcriptFile?: string | null;
  summaryMessageId?: string | null;
  endedAt?: string;
}

interface RawCallRow {
  id: string;
  activation_id: string | null;
  personal_thread_id: string;
  protocol: string;
  model: string;
  voice: string;
  status: string;
  end_reason: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number;
  usage_seconds: number | null;
  summary: string | null;
  transcript_file: string | null;
  summary_message_id: string | null;
}

interface RawEntryRow {
  id: number;
  call_id: string;
  seq: number;
  kind: string;
  text: string;
  meta_json: string | null;
  created_at: string;
}

function toCallDto(row: RawCallRow): VoiceCallDto {
  return {
    id: row.id,
    activationId: row.activation_id,
    personalThreadId: row.personal_thread_id,
    protocol: row.protocol === "realtime" ? "realtime" : "live",
    model: row.model,
    voice: row.voice,
    status: (row.status === "ended" || row.status === "error" ? row.status : "active"),
    endReason: row.end_reason,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    usageSeconds: row.usage_seconds,
    summary: row.summary,
    transcriptFile: row.transcript_file,
    summaryMessageId: row.summary_message_id
  };
}

function parseMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function toEntryDto(row: RawEntryRow): VoiceCallEntryDto {
  return {
    id: row.id,
    callId: row.call_id,
    seq: row.seq,
    kind: row.kind as VoiceCallEntryKind,
    text: row.text,
    meta: parseMeta(row.meta_json),
    createdAt: row.created_at
  };
}

/** Persistent store for voice calls and their per-call transcript/activity entries. */
export class VoiceCallStore {
  constructor(private readonly db: Database) {
    initializeVoiceSchema(this.db);
  }

  createCall(input: CreateVoiceCallInput): VoiceCallDto {
    const id = input.id ?? newId("vcall");
    const startedAt = input.startedAt ?? nowIso();
    this.db.prepare(`
      INSERT INTO voice_calls (
        id, activation_id, personal_thread_id, protocol, model, voice, status, started_at, duration_ms
      ) VALUES (?, ?, ?, 'live', ?, ?, 'active', ?, 0)
    `).run(id, input.activationId, input.personalThreadId, input.model, input.voice, startedAt);
    return this.getCallHeader(id)!;
  }

  appendEntry(callId: string, input: AppendVoiceCallEntryInput): VoiceCallEntryDto {
    const createdAt = input.createdAt ?? nowIso();
    const metaJson = input.meta ? JSON.stringify(input.meta) : null;
    const insertTx = this.db.transaction(() => {
      const next = this.db.prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM voice_call_entries WHERE call_id = ?"
      ).get(callId) as { nextSeq: number };
      const res = this.db.prepare(`
        INSERT INTO voice_call_entries (call_id, seq, kind, text, meta_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(callId, next.nextSeq, input.kind, input.text, metaJson, createdAt);
      const id = Number(res.lastInsertRowid);
      return this.db.prepare("SELECT * FROM voice_call_entries WHERE id = ?").get(id) as RawEntryRow;
    });
    return toEntryDto(insertTx());
  }

  updateUsage(callId: string, input: { usageSeconds?: number | null; durationMs?: number }): void {
    if (input.usageSeconds !== undefined && input.durationMs !== undefined) {
      this.db.prepare("UPDATE voice_calls SET usage_seconds = ?, duration_ms = ? WHERE id = ?")
        .run(input.usageSeconds, Math.max(0, Math.round(input.durationMs)), callId);
    } else if (input.usageSeconds !== undefined) {
      this.db.prepare("UPDATE voice_calls SET usage_seconds = ? WHERE id = ?")
        .run(input.usageSeconds, callId);
    } else if (input.durationMs !== undefined) {
      this.db.prepare("UPDATE voice_calls SET duration_ms = ? WHERE id = ?")
        .run(Math.max(0, Math.round(input.durationMs)), callId);
    }
  }

  finalizeCall(callId: string, input: FinalizeVoiceCallInput): void {
    const endedAt = input.endedAt ?? nowIso();
    this.db.prepare(`
      UPDATE voice_calls
      SET status = ?,
          end_reason = ?,
          ended_at = ?,
          duration_ms = ?,
          usage_seconds = COALESCE(?, usage_seconds),
          summary = COALESCE(?, summary),
          transcript_file = COALESCE(?, transcript_file),
          summary_message_id = COALESCE(?, summary_message_id)
      WHERE id = ?
    `).run(
      input.status,
      input.endReason,
      endedAt,
      Math.max(0, Math.round(input.durationMs)),
      input.usageSeconds ?? null,
      input.summary ?? null,
      input.transcriptFile ?? null,
      input.summaryMessageId ?? null,
      callId
    );
  }

  getCallHeader(callId: string): VoiceCallDto | null {
    const row = this.db.prepare("SELECT * FROM voice_calls WHERE id = ?").get(callId) as RawCallRow | undefined;
    return row ? toCallDto(row) : null;
  }

  getEntries(callId: string): VoiceCallEntryDto[] {
    const rows = this.db.prepare(
      "SELECT * FROM voice_call_entries WHERE call_id = ? ORDER BY seq ASC"
    ).all(callId) as RawEntryRow[];
    return rows.map(toEntryDto);
  }

  getCall(callId: string): VoiceCallDetailResponse | null {
    const call = this.getCallHeader(callId);
    if (!call) return null;
    return { call, entries: this.getEntries(callId) };
  }

  /** Lists any voice calls still marked `active` (used to reconcile abandoned calls at server startup). */
  listActiveCalls(): VoiceCallDto[] {
    const rows = this.db.prepare(
      "SELECT * FROM voice_calls WHERE status = 'active' ORDER BY started_at ASC"
    ).all() as RawCallRow[];
    return rows.map(toCallDto);
  }

  /** Runs a synchronous SQLite transaction on the shared database so call
   *  finalization and Personal thread summary insertion commit atomically. */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Finds an existing Personal-thread summary card message ID for `callId`
   *  so startup recovery never posts a duplicate card after a partial crash. */
  findSummaryMessageIdByCallId(threadId: string, callId: string): string | null {
    const row = this.db.prepare(`
      SELECT id
      FROM agent_messages
      WHERE thread_id = ? AND source = 'voice'
        AND json_extract(content, '$.voiceCall.callId') = ?
      ORDER BY seq DESC
      LIMIT 1
    `).get(threadId, callId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** Looks up whether a persisted `activation_id` already reached a terminal
   *  state before a server restart, preventing stale devices from superseding a
   *  fresh call after reboot. */
  getLatestActivationOutcome(activationId: string): "superseded" | "ended" | null {
    const row = this.db.prepare(`
      SELECT status, end_reason
      FROM voice_calls
      WHERE activation_id = ? AND status != 'active'
      ORDER BY started_at DESC
      LIMIT 1
    `).get(activationId) as { status: string; end_reason: string | null } | undefined;
    if (!row) return null;
    return row.end_reason === "superseded" ? "superseded" : "ended";
  }

  countEntriesByKind(callId: string, kind: VoiceCallEntryKind): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS count FROM voice_call_entries WHERE call_id = ? AND kind = ?"
    ).get(callId, kind) as { count: number };
    return row.count;
  }

  /** Returns the call's last `limit` finalized user/assistant turns in chronological order,
   *  excluding assistant utterances interrupted mid-playback so unheard words are not replayed. */
  recentDialogueTurns(callId: string, limit: number): VoiceDialogueTurn[] {
    if (limit <= 0) return [];
    const rows = this.db.prepare(`
      SELECT kind, text
      FROM voice_call_entries
      WHERE call_id = ? AND kind IN ('user', 'assistant')
        AND NOT (kind = 'assistant' AND COALESCE(json_extract(meta_json, '$.interrupted'), 0) = 1)
      ORDER BY seq DESC
      LIMIT ?
    `).all(callId, limit) as Array<{ kind: "user" | "assistant"; text: string }>;
    return rows.reverse().map((r) => ({ role: r.kind, text: r.text }));
  }
}
