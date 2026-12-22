import type { ApiErrorResponse } from "./common.js";

export type TmuxCommandKind = "ai" | "process" | "last" | "idle";

/** Passive recovery hint attached to a freshly restored tmux pane. */
export interface TerminalRestoreHintDto {
  paneId: string;
  pid: number;
  sessionName: string;
  windowName: string;
  cwd: string;
  lastCommand: string | null;
  resumeCommand: string | null;
  summary: string | null;
  commandKind: TmuxCommandKind;
  lastSeenAt: string | null;
  restoredAt: string;
}

export interface SessionPaneDto {
  paneId: string;
  index: number;
  active: boolean;
  currentCommand: string;
  currentPath: string;
  /** The title the program in the pane set (tmux `pane_title`); null when
   *  empty or tmux's default, the host name. */
  title: string | null;
  /** The pane's first process: with the id, it names this pane and no later
   *  one that reuses the id after tmux restarts. */
  pid: number;
  metadata?: {
    name: string;
    description: string;
    updatedAt: string;
  };
  /** Passive hint from a recent tmux restore (never auto-executed). */
  restoreHint?: TerminalRestoreHintDto | null;
}

export interface TmuxSnapshotPaneDto {
  paneIndex: number;
  active: boolean;
  cwd: string;
  currentCommand: string;
  title: string | null;
  metadata?: {
    name: string;
    description: string;
  };
  lastCommand: string | null;
  resumeCommand: string | null;
  summary: string | null;
  commandKind: TmuxCommandKind;
  lastSeenAt: string | null;
}

export interface TmuxSnapshotWindowDto {
  windowIndex: number;
  name: string;
  active: boolean;
  layout: string;
  panes: TmuxSnapshotPaneDto[];
}

export interface TmuxSnapshotSessionDto {
  name: string;
  ownership: "managed" | "unmanaged";
  windows: TmuxSnapshotWindowDto[];
}

export interface TmuxSnapshotSummaryDto {
  id: string;
  createdAt: string;
  reason: "auto" | "manual";
  sessionCount: number;
  windowCount: number;
  paneCount: number;
  aiCount: number;
  archivedIgnored: number;
}

export interface TmuxSnapshotDetailDto extends TmuxSnapshotSummaryDto {
  sessions: TmuxSnapshotSessionDto[];
}

export type TmuxSnapshotsResponse =
  | {
      snapshots: TmuxSnapshotSummaryDto[];
      selected: TmuxSnapshotDetailDto | null;
      frozen: boolean;
      lastCapturedAt: string | null;
    }
  | ApiErrorResponse;

export type TmuxSnapshotCreateResponse =
  | { snapshot: TmuxSnapshotDetailDto | null; message?: string }
  | ApiErrorResponse;

export interface TmuxRestoreRequest {
  snapshotId?: string;
  sessionNames?: string[];
  banner?: boolean;
}

export interface TmuxRestoreSessionResultDto {
  name: string;
  status: "restored" | "skipped_exists" | "failed";
  windowsRestored: number;
  panesRestored: number;
  error?: string;
}

export interface TmuxRestoreResultDto {
  snapshotId: string;
  snapshotCreatedAt: string;
  restoredSessions: number;
  skippedSessions: number;
  restoredWindows: number;
  restoredPanes: number;
  sessions: TmuxRestoreSessionResultDto[];
  hints: TerminalRestoreHintDto[];
}

export type TmuxRestoreResponse = { result: TmuxRestoreResultDto } | ApiErrorResponse;

export type TerminalRestoreHintDismissResponse = { ok: true } | ApiErrorResponse;

export interface SessionWindowDto {
  name: string;
  windowId: string;
  index: number;
  active: boolean;
  panes: SessionPaneDto[];
}

export interface SessionDto {
  name: string;
  windows: SessionWindowDto[];
  ownership: "managed" | "unmanaged";
  projectId: string | null;
  projectName: string | null;
}

export interface WindowDetailDto {
  sessionName: string;
  name: string;
  windowId: string;
  index: number;
  active: boolean;
  windowLayout: string;
  panes: Array<SessionPaneDto & { preview: string }>;
}

export type TmuxSessionsResponse = {
  sessions: SessionDto[];
};

/** A pane the user pinned to the Terminals page's tab row. */
export interface TerminalPinDto {
  paneId: string;
  pid: number;
  pinnedAt: string;
}

/** The Terminals page: every tmux session, and the pins in the order made. */
export type TerminalsResponse = { sessions: SessionDto[]; pins: TerminalPinDto[] } | ApiErrorResponse;

export type TerminalPinsResponse = { pins: TerminalPinDto[] } | ApiErrorResponse;

/** POST /api/terminals: the new shell's pane. */
export type NewTerminalResponse = { paneId: string; pid: number } | ApiErrorResponse;

export type SessionWindowResponse = {
  window: WindowDetailDto;
} | ApiErrorResponse;

/** Maximum byte size accepted by POST /api/terminals/images (20 MiB). */
export const TERMINAL_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/** POST /api/terminals/images: local temporary file path ready to paste into a terminal. */
export type TerminalImageResponse =
  | { path: string; mediaType: string; sizeBytes: number }
  | ApiErrorResponse;
