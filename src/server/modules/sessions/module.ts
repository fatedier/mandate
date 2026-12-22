import os from "node:os";
import type { Database } from "bun:sqlite";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import { resolveDataDir } from "../../platform/fs/data-dir.js";
import { mountSessionsRoutes } from "./session-routes.js";
import { openShell } from "./shells-session.js";
import { initializeSessionsSchema } from "./schema.js";
import { SessionService } from "./session-service.js";
import { TerminalPinStore } from "./terminal-pins-store.js";
import { mountTerminalRoutes } from "./terminal-routes.js";
import { TmuxCommandInspector } from "./tmux-command-inspector.js";
import { TmuxRestoreService } from "./tmux-restore-service.js";
import { TmuxSnapshotCollector } from "./tmux-snapshot-collector.js";
import { TmuxSnapshotStore } from "./tmux-snapshot-store.js";
import type { MandateModule } from "../module.js";

function listArchivedWorkerWindowKeys(db: Database): Set<string> {
  const rows = db
    .prepare(
      `select p.tmux_session_name as session_name, wk.tmux_window_name as window_name
       from workers wk
       join projects p on p.id = wk.project_id
       where (wk.archived_at is not null or p.archived_at is not null)
         and not exists (
           select 1
           from workers active_wk
           join projects active_p on active_p.id = active_wk.project_id
           where active_wk.archived_at is null
             and active_p.archived_at is null
             and active_p.tmux_session_name = p.tmux_session_name
             and active_wk.tmux_window_name = wk.tmux_window_name
         )`
    )
    .all() as Array<{ session_name: string; window_name: string }>;
  return new Set(rows.map((r) => `${r.session_name}:${r.window_name}`));
}

export const sessionsModule: MandateModule = {
  id: "sessions",
  schema: [initializeSessionsSchema],
  mountRoutes: (app, { deps }) => {
    const sessionDeps = {
      projects: deps.projects,
      tmuxClient: deps.tmuxClient,
      getRawState: () => deps.poller.getRaw()
    };
    mountSessionsRoutes(app, sessionDeps);
    const dataDir = resolveDataDir();
    const snapshotStore = new TmuxSnapshotStore(deps.store.db);
    const inspector = new TmuxCommandInspector(deps.tmuxClient);
    const collector = new TmuxSnapshotCollector({
      store: snapshotStore,
      inspector,
      getActiveProjectSessions: () => new Set(deps.projects.listActive().map((p) => p.tmuxSessionName)),
      getArchivedWorkerWindowKeys: () => listArchivedWorkerWindowKeys(deps.store.db),
      onHintsChanged: () => deps.sse.emit(SSE_EVENTS.terminalPinsChanged, {})
    });
    const restoreService = new TmuxRestoreService({
      store: snapshotStore,
      paneMetadata: deps.paneMetadata,
      tmuxClient: deps.tmuxClient
    });

    deps.poller?.onRawState?.((raw) => {
      void collector.observeRawState(raw);
    });

    mountTerminalRoutes(app, {
      sessions: new SessionService(sessionDeps),
      pins: new TerminalPinStore(deps.store.db),
      tmuxClient: deps.tmuxClient,
      sse: deps.sse,
      dataDir,
      getRawState: sessionDeps.getRawState,
      openShell: () => openShell({ tmuxClient: deps.tmuxClient, dataDir, homeDir: os.homedir() }),
      refreshState: () => deps.poller.pollFresh(),
      snapshots: {
        store: snapshotStore,
        collector,
        restoreService
      }
    });
  }
};
