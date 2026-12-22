import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type {
  TerminalRestoreHintDto,
  TmuxCommandKind,
  TmuxSnapshotDetailDto,
  TmuxSnapshotSessionDto,
  TmuxSnapshotSummaryDto
} from "../../../shared/api-contracts.js";

const DEFAULT_MAX_SNAPSHOTS = 20;
const DEFAULT_MAX_REMEMBERED_SLOTS = 500;

export interface RememberedPaneCommand {
  slotKey: string;
  sessionName: string;
  windowIndex: number;
  paneIndex: number;
  cwd: string;
  lastCommand: string | null;
  resumeCommand: string | null;
  summary: string | null;
  commandKind: TmuxCommandKind;
  lastSeenAt: string;
  updatedAt: string;
}

export interface SaveTmuxSnapshotInput {
  reason: "auto" | "manual";
  fingerprint: string;
  archivedIgnored: number;
  sessions: TmuxSnapshotSessionDto[];
  createdAt?: string;
}

interface SnapshotSummaryRow {
  id: string;
  created_at: string;
  reason: string;
  fingerprint: string;
  session_count: number;
  window_count: number;
  pane_count: number;
  ai_count: number;
  archived_ignored: number;
}

interface SnapshotFullRow extends SnapshotSummaryRow {
  payload_json: string;
}

interface RememberedCommandRow {
  slot_key: string;
  session_name: string;
  window_index: number;
  pane_index: number;
  cwd: string;
  last_command: string | null;
  resume_command: string | null;
  summary: string | null;
  command_kind: string;
  last_seen_at: string;
  updated_at: string;
}

interface RestoreHintRow {
  pane_id: string;
  pane_pid: number;
  session_name: string;
  window_name: string;
  cwd: string;
  last_command: string | null;
  resume_command: string | null;
  summary: string | null;
  command_kind: string;
  last_seen_at: string | null;
  restored_at: string;
  dismissed_at: string | null;
}

export function paneIdentityKey(paneId: string, panePid: number): string {
  return `pane:${paneId}:${panePid}`;
}

function asCommandKind(value: string): TmuxCommandKind {
  if (value === "ai" || value === "process" || value === "last" || value === "idle") return value;
  return "idle";
}

function asReason(value: string): "auto" | "manual" {
  return value === "manual" ? "manual" : "auto";
}

function toSummary(row: SnapshotSummaryRow): TmuxSnapshotSummaryDto {
  return {
    id: row.id,
    createdAt: row.created_at,
    reason: asReason(row.reason),
    sessionCount: row.session_count,
    windowCount: row.window_count,
    paneCount: row.pane_count,
    aiCount: row.ai_count,
    archivedIgnored: row.archived_ignored
  };
}

function toDetail(row: SnapshotFullRow): TmuxSnapshotDetailDto {
  let sessions: TmuxSnapshotSessionDto[] = [];
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (Array.isArray(parsed)) sessions = parsed as TmuxSnapshotSessionDto[];
  } catch {
    sessions = [];
  }
  return {
    ...toSummary(row),
    sessions
  };
}

function toHint(row: RestoreHintRow): TerminalRestoreHintDto {
  return {
    paneId: row.pane_id,
    pid: row.pane_pid,
    sessionName: row.session_name,
    windowName: row.window_name,
    cwd: row.cwd,
    lastCommand: row.last_command,
    resumeCommand: row.resume_command,
    summary: row.summary,
    commandKind: asCommandKind(row.command_kind),
    lastSeenAt: row.last_seen_at,
    restoredAt: row.restored_at
  };
}

export class TmuxSnapshotStore {
  constructor(
    private readonly db: Database,
    private readonly maxSnapshots = DEFAULT_MAX_SNAPSHOTS
  ) {}

  getLatestFingerprint(): string | null {
    const row = this.db
      .prepare(`select fingerprint from tmux_snapshots order by created_at desc limit 1`)
      .get() as { fingerprint: string } | undefined;
    return row?.fingerprint ?? null;
  }

  getLatestSummary(): TmuxSnapshotSummaryDto | null {
    const row = this.db
      .prepare(
        `select id, created_at, reason, fingerprint, session_count, window_count,
                pane_count, ai_count, archived_ignored
         from tmux_snapshots
         order by created_at desc
         limit 1`
      )
      .get() as SnapshotSummaryRow | undefined;
    return row ? toSummary(row) : null;
  }

  getLatest(): TmuxSnapshotDetailDto | null {
    const row = this.db
      .prepare(
        `select id, created_at, reason, fingerprint, session_count, window_count,
                pane_count, ai_count, archived_ignored, payload_json
         from tmux_snapshots
         order by created_at desc
         limit 1`
      )
      .get() as SnapshotFullRow | undefined;
    return row ? toDetail(row) : null;
  }

  getById(id: string): TmuxSnapshotDetailDto | null {
    const row = this.db
      .prepare(
        `select id, created_at, reason, fingerprint, session_count, window_count,
                pane_count, ai_count, archived_ignored, payload_json
         from tmux_snapshots
         where id = ?`
      )
      .get(id) as SnapshotFullRow | undefined;
    return row ? toDetail(row) : null;
  }

  listSummaries(limit = DEFAULT_MAX_SNAPSHOTS): TmuxSnapshotSummaryDto[] {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `select id, created_at, reason, fingerprint, session_count, window_count,
                pane_count, ai_count, archived_ignored
         from tmux_snapshots
         order by created_at desc
         limit ?`
      )
      .all(bounded) as SnapshotSummaryRow[];
    return rows.map(toSummary);
  }

  saveSnapshot(input: SaveTmuxSnapshotInput): TmuxSnapshotDetailDto {
    const id = `snap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    let windowCount = 0;
    let paneCount = 0;
    let aiCount = 0;
    for (const session of input.sessions) {
      windowCount += session.windows.length;
      for (const win of session.windows) {
        paneCount += win.panes.length;
        for (const pane of win.panes) {
          if (pane.commandKind === "ai") aiCount += 1;
        }
      }
    }
    const payloadJson = JSON.stringify(input.sessions);
    this.db.prepare(
      `insert into tmux_snapshots
        (id, created_at, reason, fingerprint, session_count, window_count,
         pane_count, ai_count, archived_ignored, payload_json)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      createdAt,
      input.reason,
      input.fingerprint,
      input.sessions.length,
      windowCount,
      paneCount,
      aiCount,
      input.archivedIgnored,
      payloadJson
    );
    this.pruneSnapshots();
    return {
      id,
      createdAt,
      reason: input.reason,
      sessionCount: input.sessions.length,
      windowCount,
      paneCount,
      aiCount,
      archivedIgnored: input.archivedIgnored,
      sessions: input.sessions
    };
  }

  private pruneSnapshots(): void {
    this.db.prepare(
      `delete from tmux_snapshots
       where id not in (
         select id from tmux_snapshots
         order by created_at desc
         limit ?
       )`
    ).run(this.maxSnapshots);
  }

  upsertRememberedCommand(
    entry: Omit<RememberedPaneCommand, "slotKey" | "updatedAt"> & {
      paneId: string;
      panePid: number;
      updatedAt?: string;
    }
  ): void {
    const slotKey = paneIdentityKey(entry.paneId, entry.panePid);
    const updatedAt = entry.updatedAt ?? new Date().toISOString();
    this.db.prepare(
      `insert into tmux_pane_last_commands
        (slot_key, session_name, window_index, pane_index, cwd, last_command,
         resume_command, summary, command_kind, last_seen_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(slot_key) do update set
         session_name = excluded.session_name,
         window_index = excluded.window_index,
         pane_index = excluded.pane_index,
         cwd = excluded.cwd,
         last_command = excluded.last_command,
         resume_command = excluded.resume_command,
         summary = excluded.summary,
         command_kind = excluded.command_kind,
         last_seen_at = excluded.last_seen_at,
         updated_at = excluded.updated_at`
    ).run(
      slotKey,
      entry.sessionName,
      entry.windowIndex,
      entry.paneIndex,
      entry.cwd,
      entry.lastCommand,
      entry.resumeCommand,
      entry.summary,
      entry.commandKind,
      entry.lastSeenAt,
      updatedAt
    );
    this.pruneRememberedCommands();
  }

  deleteRememberedCommand(paneId: string, panePid: number): void {
    this.db.prepare(`delete from tmux_pane_last_commands where slot_key = ?`)
      .run(paneIdentityKey(paneId, panePid));
  }

  /** Removes remembered commands for panes that are no longer live with the same pid.
   *  When `olderThanIso` is given (e.g. when a tmux poll started), records created or
   *  updated at/after that instant are preserved against older in-flight polls. */
  pruneDeadRememberedCommands(
    live: ReadonlyArray<{ paneId: string; pid: number }>,
    olderThanIso?: string
  ): number {
    const alive = new Set(live.map((p) => paneIdentityKey(p.paneId, p.pid)));
    const rows = this.db
      .prepare(`select slot_key, updated_at from tmux_pane_last_commands`)
      .all() as Array<{ slot_key: string; updated_at: string }>;
    let removed = 0;
    for (const row of rows) {
      if (olderThanIso && row.updated_at >= olderThanIso) continue;
      if (!alive.has(row.slot_key)) {
        this.db.prepare(`delete from tmux_pane_last_commands where slot_key = ?`).run(row.slot_key);
        removed += 1;
      }
    }
    return removed;
  }

  loadRememberedCommands(): Map<string, RememberedPaneCommand> {
    const rows = this.db
      .prepare(
        `select slot_key, session_name, window_index, pane_index, cwd, last_command,
                resume_command, summary, command_kind, last_seen_at, updated_at
         from tmux_pane_last_commands`
      )
      .all() as RememberedCommandRow[];
    const map = new Map<string, RememberedPaneCommand>();
    for (const row of rows) {
      map.set(row.slot_key, {
        slotKey: row.slot_key,
        sessionName: row.session_name,
        windowIndex: row.window_index,
        paneIndex: row.pane_index,
        cwd: row.cwd,
        lastCommand: row.last_command,
        resumeCommand: row.resume_command,
        summary: row.summary,
        commandKind: asCommandKind(row.command_kind),
        lastSeenAt: row.last_seen_at,
        updatedAt: row.updated_at
      });
    }
    return map;
  }

  private pruneRememberedCommands(): void {
    this.db.prepare(
      `delete from tmux_pane_last_commands
       where slot_key not in (
         select slot_key from tmux_pane_last_commands
         order by updated_at desc
         limit ?
       )`
    ).run(DEFAULT_MAX_REMEMBERED_SLOTS);
  }

  upsertRestoreHint(hint: TerminalRestoreHintDto): void {
    this.db.prepare(
      `insert into tmux_restore_hints
        (pane_id, pane_pid, session_name, window_name, cwd, last_command,
         resume_command, summary, command_kind, last_seen_at, restored_at, dismissed_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)
       on conflict(pane_id) do update set
         pane_pid = excluded.pane_pid,
         session_name = excluded.session_name,
         window_name = excluded.window_name,
         cwd = excluded.cwd,
         last_command = excluded.last_command,
         resume_command = excluded.resume_command,
         summary = excluded.summary,
         command_kind = excluded.command_kind,
         last_seen_at = excluded.last_seen_at,
         restored_at = excluded.restored_at,
         dismissed_at = null`
    ).run(
      hint.paneId,
      hint.pid,
      hint.sessionName,
      hint.windowName,
      hint.cwd,
      hint.lastCommand,
      hint.resumeCommand,
      hint.summary,
      hint.commandKind,
      hint.lastSeenAt,
      hint.restoredAt
    );
  }

  listActiveRestoreHints(): TerminalRestoreHintDto[] {
    const rows = this.db
      .prepare(
        `select pane_id, pane_pid, session_name, window_name, cwd, last_command,
                resume_command, summary, command_kind, last_seen_at, restored_at, dismissed_at
         from tmux_restore_hints
         where dismissed_at is null
         order by restored_at desc`
      )
      .all() as RestoreHintRow[];
    return rows.map(toHint);
  }

  getActiveRestoreHint(paneId: string, pid: number): TerminalRestoreHintDto | null {
    const row = this.db
      .prepare(
        `select pane_id, pane_pid, session_name, window_name, cwd, last_command,
                resume_command, summary, command_kind, last_seen_at, restored_at, dismissed_at
         from tmux_restore_hints
         where pane_id = ? and pane_pid = ? and dismissed_at is null`
      )
      .get(paneId, pid) as RestoreHintRow | undefined;
    return row ? toHint(row) : null;
  }

  dismissRestoreHint(paneId: string, pid?: number): boolean {
    const now = new Date().toISOString();
    const res = pid !== undefined
      ? this.db
          .prepare(`update tmux_restore_hints set dismissed_at = ? where pane_id = ? and pane_pid = ? and dismissed_at is null`)
          .run(now, paneId, pid)
      : this.db
          .prepare(`update tmux_restore_hints set dismissed_at = ? where pane_id = ? and dismissed_at is null`)
          .run(now, paneId);
    return res.changes > 0;
  }

  /** Removes restore hints for panes that are no longer live with the same pid.
   *  When `olderThanIso` is given, hints written at/after that timestamp are kept
   *  so an older in-flight poll cannot wipe freshly restored panes. */
  pruneDeadRestoreHints(
    live: ReadonlyArray<{ paneId: string; pid: number }>,
    olderThanIso?: string
  ): number {
    const alive = new Set(live.map((p) => `${p.paneId}:${p.pid}`));
    const rows = this.db
      .prepare(`select pane_id, pane_pid, restored_at from tmux_restore_hints`)
      .all() as Array<{ pane_id: string; pane_pid: number; restored_at: string }>;
    let removed = 0;
    for (const row of rows) {
      if (olderThanIso && row.restored_at >= olderThanIso) continue;
      if (!alive.has(`${row.pane_id}:${row.pane_pid}`)) {
        this.db.prepare(`delete from tmux_restore_hints where pane_id = ? and pane_pid = ?`).run(row.pane_id, row.pane_pid);
        removed += 1;
      }
    }
    return removed;
  }
}
