import * as fs from "node:fs";
import * as os from "node:os";
import type {
  TerminalRestoreHintDto,
  TmuxRestoreRequest,
  TmuxRestoreResultDto,
  TmuxRestoreSessionResultDto,
  TmuxSnapshotDetailDto,
  TmuxSnapshotPaneDto,
  TmuxSnapshotSessionDto,
  TmuxSnapshotWindowDto
} from "../../../shared/api-contracts.js";
import { commandFailureMessage } from "../../platform/process/command-runner.js";
import { detectUserShell } from "../../platform/process/shell-snapshot.js";
import {
  tmuxCommand,
  tmuxListSessions,
  TmuxNotInstalledError,
  isTmuxNotInstalled,
  type TmuxClient
} from "../../platform/tmux/tmux-commands.js";
import type { PaneMetadataStore } from "../panes/pane-metadata-store.js";
import type { TmuxSnapshotStore } from "./tmux-snapshot-store.js";

const PANE_CREATE_FORMAT = "#{window_id} #{window_index} #{pane_id} #{pane_pid}";

/** Strictly data-only shell wrapper: prints a dim passive banner from `$1`
 *  without ever evaluating command text, then execs the user's login shell `$2`. */
const BANNER_WRAPPER_SCRIPT = "printf '\\033[2m%s\\033[0m\\n\\n' \"$1\"; exec \"$2\" -l";

export interface TmuxRestoreServiceDeps {
  store: TmuxSnapshotStore;
  paneMetadata?: PaneMetadataStore;
  tmuxClient: TmuxClient;
  homeDir?: string;
  userShellPath?: string;
  dirExists?: (dirPath: string) => boolean;
}

export interface RestorePlanSession {
  name: string;
  alreadyExists: boolean;
  windows: TmuxSnapshotWindowDto[];
}

export interface RestorePlan {
  snapshot: TmuxSnapshotDetailDto;
  sessions: RestorePlanSession[];
}

function defaultDirExists(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function sanitizeBannerText(text: string): string {
  // Remove ANSI escape sequences and control characters so restored pane output
  // can never spoof terminal control sequences.
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s{2,}/g, " ").trim();
}

function compactHome(dirPath: string, homeDir: string): string {
  if (!dirPath) return "~";
  if (dirPath === homeDir) return "~";
  if (dirPath.startsWith(`${homeDir}/`)) return `~${dirPath.slice(homeDir.length)}`;
  return dirPath;
}

function formatShortTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function buildPaneBannerText(
  sessionName: string,
  windowIndex: number,
  pane: TmuxSnapshotPaneDto,
  resolvedCwd: string,
  homeDir: string
): string {
  const location = `${sessionName}:${windowIndex}.${pane.paneIndex}`;
  const pathLabel = compactHome(resolvedCwd, homeDir);
  const time = formatShortTime(pane.lastSeenAt);
  const header = time
    ? `[mandate] restored ${location} · ${pathLabel} · last seen ${time}`
    : `[mandate] restored ${location} · ${pathLabel}`;

  const command = pane.resumeCommand || pane.lastCommand;
  if (!command) {
    return `${header}\n[mandate] last state: idle shell`;
  }

  const lines = [
    header,
    `[mandate] last cmd: ${sanitizeBannerText(command)}`
  ];
  if (pane.summary) {
    lines.push(`[mandate] context:  ${sanitizeBannerText(pane.summary)}`);
  }
  return lines.join("\n");
}

function parseCreatedPane(stdout: string): { windowId: string; windowIndex: number; paneId: string; pid: number } {
  const line = (stdout.split("\n")[0] ?? "").trim();
  const [windowId, windowIndexRaw, paneId, pidRaw] = line.split(/\s+/);
  const windowIndex = Number(windowIndexRaw);
  const pid = Number(pidRaw);
  if (
    !windowId
    || !Number.isInteger(windowIndex)
    || windowIndex < 0
    || !paneId?.startsWith("%")
    || !Number.isInteger(pid)
    || pid <= 0
  ) {
    throw new Error(`tmux returned unexpected pane output: ${line || "(empty)"}`);
  }
  return { windowId, windowIndex, paneId, pid };
}

function filterSnapshotSessions(
  sessions: readonly TmuxSnapshotSessionDto[],
  request: TmuxRestoreRequest
): TmuxSnapshotSessionDto[] {
  const sessionFilter = request.sessionNames && request.sessionNames.length > 0
    ? new Set(request.sessionNames)
    : null;

  const out: TmuxSnapshotSessionDto[] = [];
  for (const session of sessions) {
    if (sessionFilter && !sessionFilter.has(session.name)) continue;
    if (session.windows.length === 0) continue;
    out.push(session);
  }
  return out;
}

export class TmuxRestoreService {
  private readonly homeDir: string;
  private readonly dirExists: (dirPath: string) => boolean;

  constructor(private readonly deps: TmuxRestoreServiceDeps) {
    this.homeDir = deps.homeDir ?? os.homedir();
    this.dirExists = deps.dirExists ?? defaultDirExists;
  }

  private resolveShellPath(): string {
    if (this.deps.userShellPath) return this.deps.userShellPath;
    // Prefer the user's actual interactive login shell (including fish / nu)
    // rather than detectUserShell()'s bash/zsh/sh-only fallback, while ignoring
    // non-interactive placeholders such as nologin/false.
    try {
      const passwdShell = os.userInfo().shell?.trim();
      if (
        passwdShell
        && !/(?:^|\/)(?:nologin|false)$/.test(passwdShell)
        && fs.existsSync(passwdShell)
      ) {
        return passwdShell;
      }
    } catch {
      // Fall through when passwd entry is unavailable.
    }
    return detectUserShell().path;
  }

  private resolveCwd(cwd: string): string {
    if (cwd && this.dirExists(cwd)) return cwd;
    return this.homeDir;
  }

  private paneCommandArgs(
    bannerEnabled: boolean,
    sessionName: string,
    windowIndex: number,
    pane: TmuxSnapshotPaneDto,
    resolvedCwd: string
  ): string[] {
    const shellPath = this.resolveShellPath();
    if (!bannerEnabled) {
      // Explicitly start a clean login shell so a user's tmux `default-command`
      // is never auto-executed when banners are disabled.
      return [shellPath, "-l"];
    }
    const banner = buildPaneBannerText(sessionName, windowIndex, pane, resolvedCwd, this.homeDir);
    return ["/bin/sh", "-c", BANNER_WRAPPER_SCRIPT, "mandate-restore", banner, shellPath];
  }

  async plan(request: TmuxRestoreRequest = {}): Promise<RestorePlan | null> {
    const snapshot = request.snapshotId
      ? this.deps.store.getById(request.snapshotId)
      : this.deps.store.getLatest();
    if (!snapshot) return null;

    const existingSessions = new Set(await tmuxListSessions(this.deps.tmuxClient).catch(() => []));
    const filtered = filterSnapshotSessions(snapshot.sessions, request);
    return {
      snapshot,
      sessions: filtered.map((sess) => ({
        name: sess.name,
        alreadyExists: existingSessions.has(sess.name),
        windows: sess.windows
      }))
    };
  }

  async restore(request: TmuxRestoreRequest = {}): Promise<TmuxRestoreResultDto> {
    const plan = await this.plan(request);
    if (!plan) {
      throw new Error(
        request.snapshotId
          ? `Snapshot "${request.snapshotId}" not found.`
          : "No saved tmux snapshots found."
      );
    }

    const bannerEnabled = request.banner !== false;
    const sessionResults: TmuxRestoreSessionResultDto[] = [];
    const hints: TerminalRestoreHintDto[] = [];
    let restoredSessions = 0;
    let skippedSessions = 0;
    let restoredWindows = 0;
    let restoredPanes = 0;

    for (const sess of plan.sessions) {
      if (sess.alreadyExists) {
        skippedSessions += 1;
        sessionResults.push({
          name: sess.name,
          status: "skipped_exists",
          windowsRestored: 0,
          panesRestored: 0
        });
        continue;
      }

      try {
        const result = await this.restoreSession(sess, bannerEnabled);
        restoredSessions += 1;
        restoredWindows += result.windowsRestored;
        restoredPanes += result.panesRestored;
        hints.push(...result.hints);
        sessionResults.push({
          name: sess.name,
          status: "restored",
          windowsRestored: result.windowsRestored,
          panesRestored: result.panesRestored
        });
      } catch (error) {
        if (error instanceof TmuxNotInstalledError) throw error;
        sessionResults.push({
          name: sess.name,
          status: "failed",
          windowsRestored: 0,
          panesRestored: 0,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return {
      snapshotId: plan.snapshot.id,
      snapshotCreatedAt: plan.snapshot.createdAt,
      restoredSessions,
      skippedSessions,
      restoredWindows,
      restoredPanes,
      sessions: sessionResults,
      hints
    };
  }

  private async restoreSession(
    sess: RestorePlanSession,
    bannerEnabled: boolean
  ): Promise<{ windowsRestored: number; panesRestored: number; hints: TerminalRestoreHintDto[] }> {
    const hints: TerminalRestoreHintDto[] = [];
    let windowsRestored = 0;
    let panesRestored = 0;
    let activeWindowId: string | null = null;
    let sessionCreated = false;

    try {
      for (let winPos = 0; winPos < sess.windows.length; winPos += 1) {
        const win = sess.windows[winPos]!;
        const panes = win.panes;
        if (panes.length === 0) continue;

        const firstPane = panes[0]!;
        const firstCwd = this.resolveCwd(firstPane.cwd);
        const firstCmd = this.paneCommandArgs(bannerEnabled, sess.name, win.windowIndex, firstPane, firstCwd);

        let firstCreated: { windowId: string; windowIndex: number; paneId: string; pid: number };
        if (winPos === 0) {
          const res = await tmuxCommand(
            this.deps.tmuxClient,
            ["new-session", "-d", "-x", "240", "-y", "80", "-P", "-F", PANE_CREATE_FORMAT, "-s", sess.name, "-n", win.name, "-c", firstCwd, ...firstCmd],
            { timeout: 4000 }
          );
          if (isTmuxNotInstalled(res)) throw new TmuxNotInstalledError();
          if (res.status !== 0) {
            throw new Error(commandFailureMessage(res, `tmux new-session failed for ${sess.name}`));
          }
          sessionCreated = true;
          firstCreated = parseCreatedPane(res.stdout);
          // Preserve saved window index (e.g. gaps or selective restore of window 3).
          if (firstCreated.windowIndex !== win.windowIndex) {
            await tmuxCommand(
              this.deps.tmuxClient,
              ["move-window", "-s", firstCreated.windowId, "-t", `=${sess.name}:${win.windowIndex}`],
              { timeout: 2000 }
            ).catch(() => {});
          }
        } else {
          let res = await tmuxCommand(
            this.deps.tmuxClient,
            ["new-window", "-d", "-P", "-F", PANE_CREATE_FORMAT, "-t", `=${sess.name}:${win.windowIndex}`, "-n", win.name, "-c", firstCwd, ...firstCmd],
            { timeout: 4000 }
          );
          if (res.status !== 0) {
            res = await tmuxCommand(
              this.deps.tmuxClient,
              ["new-window", "-d", "-P", "-F", PANE_CREATE_FORMAT, "-t", `=${sess.name}:`, "-n", win.name, "-c", firstCwd, ...firstCmd],
              { timeout: 4000 }
            );
          }
          if (res.status !== 0) {
            throw new Error(commandFailureMessage(res, `tmux new-window failed for ${sess.name}:${win.name}`));
          }
          firstCreated = parseCreatedPane(res.stdout);
        }

        windowsRestored += 1;
        panesRestored += 1;
        if (win.active) activeWindowId = firstCreated.windowId;

        const createdPanes: Array<{ pane: TmuxSnapshotPaneDto; paneId: string; pid: number; cwd: string }> = [
          { pane: firstPane, paneId: firstCreated.paneId, pid: firstCreated.pid, cwd: firstCwd }
        ];

        // Always target the previously created pane so tmux inserts each new
        // split immediately after it, preserving exact saved pane ordering (A/B/C).
        let previousPaneId = firstCreated.paneId;
        for (let pIdx = 1; pIdx < panes.length; pIdx += 1) {
          const pane = panes[pIdx]!;
          const cwd = this.resolveCwd(pane.cwd);
          const cmd = this.paneCommandArgs(bannerEnabled, sess.name, win.windowIndex, pane, cwd);
          let res = await tmuxCommand(
            this.deps.tmuxClient,
            ["split-window", "-d", "-P", "-F", PANE_CREATE_FORMAT, "-t", previousPaneId, "-c", cwd, ...cmd],
            { timeout: 4000 }
          );
          if (res.status !== 0) {
            // Rebalance existing panes to tiled layout and retry once so dense
            // multi-pane windows don't run out of space before select-layout.
            await tmuxCommand(this.deps.tmuxClient, ["select-layout", "-t", firstCreated.windowId, "tiled"], { timeout: 1500 }).catch(() => {});
            res = await tmuxCommand(
              this.deps.tmuxClient,
              ["split-window", "-d", "-P", "-F", PANE_CREATE_FORMAT, "-t", previousPaneId, "-c", cwd, ...cmd],
              { timeout: 4000 }
            );
          }
          if (res.status !== 0) {
            throw new Error(
              commandFailureMessage(res, `tmux split-window failed for ${sess.name}:${win.name} pane ${pane.paneIndex}`)
            );
          }
          const splitCreated = parseCreatedPane(res.stdout);
          previousPaneId = splitCreated.paneId;
          panesRestored += 1;
          createdPanes.push({ pane, paneId: splitCreated.paneId, pid: splitCreated.pid, cwd });
        }

        // Restore split geometry if all panes in the window were created.
        if (win.layout && createdPanes.length === panes.length && panes.length > 1) {
          await tmuxCommand(
            this.deps.tmuxClient,
            ["select-layout", "-t", firstCreated.windowId, win.layout],
            { timeout: 2000 }
          ).catch(() => {});
        }

        // Restore active pane selection, pane metadata, and passive hints.
        for (const item of createdPanes) {
          if (item.pane.active && createdPanes.length > 1) {
            await tmuxCommand(
              this.deps.tmuxClient,
              ["select-pane", "-t", item.paneId],
              { timeout: 1500 }
            ).catch(() => {});
          }
          if (this.deps.paneMetadata) {
            // tmux reuses pane IDs (%0, %1, ...) after a server restart; always
            // clear any stale row (including prior workerId ownership) first.
            this.deps.paneMetadata.delete(item.paneId);
            if (item.pane.metadata && (item.pane.metadata.name || item.pane.metadata.description)) {
              this.deps.paneMetadata.upsert({
                paneId: item.paneId,
                sessionName: sess.name,
                windowName: win.name,
                name: item.pane.metadata.name,
                description: item.pane.metadata.description
              });
            }
          }
          if (item.pane.resumeCommand || item.pane.lastCommand) {
            // Stamp each record after its tmux pane already exists so any
            // concurrent poll that enumerated before pane creation has an
            // earlier `enumeratedAt` and cannot prune these records.
            const writtenAt = new Date().toISOString();
            const hint: TerminalRestoreHintDto = {
              paneId: item.paneId,
              pid: item.pid,
              sessionName: sess.name,
              windowName: win.name,
              cwd: item.cwd,
              lastCommand: item.pane.lastCommand,
              resumeCommand: item.pane.resumeCommand,
              summary: item.pane.summary,
              commandKind: item.pane.commandKind,
              lastSeenAt: item.pane.lastSeenAt,
              restoredAt: writtenAt
            };
            this.deps.store.upsertRestoreHint(hint);
            // Synchronize remembered commands with the restored snapshot so
            // subsequent auto-snapshots preserve the restored state instead of
            // inheriting stale commands from another workspace.
            this.deps.store.upsertRememberedCommand({
              paneId: item.paneId,
              panePid: item.pid,
              sessionName: sess.name,
              windowIndex: win.windowIndex,
              paneIndex: item.pane.paneIndex,
              cwd: item.cwd,
              lastCommand: item.pane.lastCommand,
              resumeCommand: item.pane.resumeCommand,
              summary: item.pane.summary,
              commandKind: item.pane.commandKind,
              lastSeenAt: item.pane.lastSeenAt ?? writtenAt,
              updatedAt: writtenAt
            });
            hints.push(hint);
          } else {
            this.deps.store.deleteRememberedCommand(item.paneId, item.pid);
          }
        }
      }

      if (activeWindowId) {
        await tmuxCommand(
          this.deps.tmuxClient,
          ["select-window", "-t", activeWindowId],
          { timeout: 1500 }
        ).catch(() => {});
      }

      return { windowsRestored, panesRestored, hints };
    } catch (error) {
      // Tear down a half-created session so retrying restore can recreate it cleanly
      // instead of skipping it as already existing with missing panes/windows.
      if (sessionCreated) {
        await tmuxCommand(this.deps.tmuxClient, ["kill-session", "-t", `=${sess.name}`], { timeout: 2000 }).catch(() => {});
        for (const hint of hints) {
          this.deps.store.dismissRestoreHint(hint.paneId, hint.pid);
          this.deps.store.deleteRememberedCommand(hint.paneId, hint.pid);
        }
      }
      throw error;
    }
  }
}
