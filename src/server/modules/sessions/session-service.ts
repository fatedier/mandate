import os from "node:os";
import type { ProjectsStore } from "../projects/projects-store.js";
import {
  type TmuxClient,
  capturePanePreview,
  tmuxListSessionsWithWindows
} from "../../platform/tmux/tmux.js";
import type { RawTmuxPane, RawTmuxState } from "../../platform/tmux/tmux-types.js";
import type {
  SessionDto,
  SessionPaneDto,
  SessionWindowDto,
  WindowDetailDto
} from "../../../shared/api-contracts.js";

export interface SessionsApiDeps {
  projects: ProjectsStore;
  tmuxClient: TmuxClient;
  /** Latest raw tmux poll result. Used to enrich sessions with windows + panes
   *  beyond what `tmuxListSessionsWithWindows` (name-only) returns. */
  getRawState: () => RawTmuxState | null;
}

export class SessionService {
  constructor(private readonly deps: SessionsApiDeps) {}

  async listSessions(): Promise<SessionDto[]> {
    const sessions = await tmuxListSessionsWithWindows(this.deps.tmuxClient);
    return buildSessionsDto(sessions, this.deps.getRawState(), this.projectsBySession());
  }

  /** By tmux's window id: names repeat (every shell window is `zsh`) and change. */
  async getWindow(windowId: string): Promise<WindowDetailDto | null> {
    const raw = this.deps.getRawState();
    if (!raw) return null;

    const window = raw.windows.find((w) => w.windowId === windowId);
    if (!window) return null;
    const sessionName = window.sessionName;

    const panes = raw.panes.filter((p) => p.windowId === window.windowId);
    const previews = await Promise.all(
      panes.map((p: RawTmuxPane) => capturePanePreview(p.paneId, 6, this.deps.tmuxClient).catch(() => ""))
    );

    return {
      sessionName,
      name: window.windowName,
      windowId: window.windowId,
      index: Number(window.windowIndex ?? 0),
      active: Boolean(window.windowActive),
      windowLayout: window.windowLayout ?? "",
      panes: panes.map((p, i: number) => ({ ...sessionPaneDto(p), preview: previews[i] ?? "" }))
    };
  }

  hasRawState(): boolean {
    return Boolean(this.deps.getRawState());
  }

  private projectsBySession(): Map<string, { id: string; name: string }> {
    const projectsBySession = new Map<string, { id: string; name: string }>();
    for (const project of this.deps.projects.listActive()) {
      projectsBySession.set(project.tmuxSessionName, { id: project.id, name: project.name });
    }
    return projectsBySession;
  }

}

export function buildSessionsDto(
  sessions: Array<{ name: string; windows: string[] }>,
  raw: RawTmuxState | null,
  projectsBySession: Map<string, { id: string; name: string }>
): SessionDto[] {
  const rawWindows = raw?.windows ?? [];
  const rawPanes = raw?.panes ?? [];
  const windowsBySession = new Map<string, typeof rawWindows>();
  for (const w of rawWindows) {
    let list = windowsBySession.get(w.sessionName);
    if (!list) {
      list = [];
      windowsBySession.set(w.sessionName, list);
    }
    list.push(w);
  }
  const panesByWindow = new Map<string, RawTmuxPane[]>();
  for (const p of rawPanes) {
    const key = `${p.sessionName}\0${p.windowId}`;
    let list = panesByWindow.get(key);
    if (!list) {
      list = [];
      panesByWindow.set(key, list);
    }
    list.push(p);
  }

  return sessions.map((s) => {
    const owner = projectsBySession.get(s.name);
    const windowsForSession = windowsBySession.get(s.name) ?? [];

    // Fall back to name-only windows if the raw poll hasn't caught up yet
    // (immediately after server start, before the first tmux poll completes).
    const windows: SessionWindowDto[] = windowsForSession.length > 0
      ? windowsForSession.map((w) => ({
          name: w.windowName,
          windowId: w.windowId,
          index: Number(w.windowIndex ?? 0),
          active: Boolean(w.windowActive),
          panes: (panesByWindow.get(`${s.name}\0${w.windowId}`) ?? []).map(sessionPaneDto)
        }))
      : s.windows.map((name) => ({
          name,
          windowId: "",
          index: 0,
          active: false,
          panes: []
        }));

    return {
      name: s.name,
      windows,
      ownership: owner ? "managed" as const : "unmanaged" as const,
      projectId: owner?.id ?? null,
      projectName: owner?.name ?? null
    };
  });
}

const LOCAL_HOSTNAME = os.hostname();
const LOCAL_SHORT_HOSTNAME = LOCAL_HOSTNAME.split(".")[0];

/** tmux titles a pane with the host name until its program sets one. */
function programTitle(title: string | undefined): string | null {
  const text = (title ?? "").trim();
  if (!text) return null;
  return text === LOCAL_HOSTNAME || text === LOCAL_SHORT_HOSTNAME ? null : text;
}

function sessionPaneDto(p: RawTmuxPane): SessionPaneDto {
  return {
    paneId: p.paneId,
    index: Number(p.paneIndex ?? 0),
    active: Boolean(p.paneActive),
    currentCommand: p.currentCommand ?? "",
    currentPath: p.currentPath ?? "",
    title: programTitle(p.paneTitle),
    pid: Number(p.panePid ?? 0),
    ...(p.metadata ? { metadata: p.metadata } : {})
  };
}
