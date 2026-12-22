import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { Database } from "bun:sqlite";
import { errorText } from "../../../shared/error-text.js";
import { resolveDataDir } from "../../platform/fs/data-dir.js";
import { DEFAULT_TMUX, getRawTmuxState, type TmuxClient } from "../../platform/tmux/tmux.js";
import { initializePanesSchema } from "../panes/schema.js";
import { PaneMetadataStore } from "../panes/pane-metadata-store.js";
import { initializeSessionsSchema } from "./schema.js";
import { TmuxCommandInspector } from "./tmux-command-inspector.js";
import { TmuxRestoreService } from "./tmux-restore-service.js";
import { TmuxSnapshotCollector } from "./tmux-snapshot-collector.js";
import { TmuxSnapshotStore } from "./tmux-snapshot-store.js";

export interface TmuxCliDeps {
  tmuxClient?: TmuxClient;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  homeDir?: string;
  userShellPath?: string;
}

function tmuxHelp(): string {
  return `Usage: mandate tmux <subcommand> [options]

Offline tmux snapshot & passive-hint recovery (works without mandate serve).

Subcommands:
  snapshots             List saved healthy tmux snapshots
  restore               Rebuild tmux sessions/windows/layouts (never auto-executes commands)
  save                  Capture and save a tmux snapshot right now

Common options:
  -h, --help            Show help
      --data-dir <path> Data directory (default: ~/.mandate, env MANDATE_DATA_DIR)
      --json            Output machine-readable JSON

Restore options:
      --snapshot <id>   Restore a specific snapshot ID (default: latest)
      --session <list>  Comma-separated session names to restore (default: all)
      --dry-run         Preview sessions/windows and last commands without touching tmux
      --no-banner       Start restored panes without the dim last-command banner
  -v, --verbose         Expand per-pane details in summary / dry-run output

Snapshots options:
      --limit <n>       Maximum snapshots to list (default: 20)
`;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare(`select 1 from sqlite_master where type = 'table' and name = ?`)
    .get(name);
  return Boolean(row);
}

function queryActiveProjectSessions(db: Database): Set<string> {
  if (!tableExists(db, "projects")) return new Set();
  const rows = db
    .prepare(`select tmux_session_name from projects where archived_at is null`)
    .all() as Array<{ tmux_session_name: string }>;
  return new Set(rows.map((r) => r.tmux_session_name).filter(Boolean));
}

function queryArchivedWorkerWindows(db: Database): Set<string> {
  if (!tableExists(db, "workers") || !tableExists(db, "projects")) return new Set();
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

function openCliDatabase(dataDir: string, mode: "readonly" | "readwrite"): Database | null {
  const dbPath = path.join(dataDir, "mandate.db");
  if (mode === "readonly") {
    if (!fs.existsSync(dbPath)) return null;
    const db = new Database(dbPath, { readonly: true });
    db.exec("pragma busy_timeout = 5000");
    return db;
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  db.exec("pragma busy_timeout = 5000");
  db.exec("pragma journal_mode = wal");
  db.exec("pragma synchronous = normal");
  initializeSessionsSchema(db);
  initializePanesSchema(db);
  return db;
}

function formatLocalTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export async function runTmuxCli(args: string[], deps: TmuxCliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const err = deps.stderr ?? ((line: string) => console.error(line));
  const tmuxClient = deps.tmuxClient ?? DEFAULT_TMUX;

  const subcommand = args[0];
  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    out(tmuxHelp());
    return 0;
  }
  if (!["snapshots", "restore", "save"].includes(subcommand)) {
    err(`mandate tmux: unknown subcommand "${subcommand}"`);
    err("");
    err(tmuxHelp());
    return 1;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: args.slice(1),
      options: {
        help: { type: "boolean", short: "h" },
        "data-dir": { type: "string" },
        json: { type: "boolean" },
        limit: { type: "string" },
        snapshot: { type: "string" },
        session: { type: "string" },
        "dry-run": { type: "boolean" },
        "no-banner": { type: "boolean" },
        verbose: { type: "boolean", short: "v" }
      },
      strict: true,
      allowPositionals: false
    });
  } catch (error) {
    err(`mandate tmux ${subcommand}: ${errorText(error)}`);
    return 1;
  }

  const values = parsed.values;
  if (values.help) {
    out(tmuxHelp());
    return 0;
  }

  const dataDir = typeof values["data-dir"] === "string" && values["data-dir"].trim()
    ? path.resolve(values["data-dir"])
    : resolveDataDir();
  const asJson = Boolean(values.json);

  if (subcommand === "snapshots") {
    const limit = typeof values.limit === "string" && /^\d+$/.test(values.limit)
      ? Math.max(1, Math.min(100, Number(values.limit)))
      : 20;
    const db = openCliDatabase(dataDir, "readonly");
    if (!db) {
      if (asJson) out(JSON.stringify({ snapshots: [] }));
      else out(`No Mandate database found in ${dataDir}.`);
      return 0;
    }
    try {
      if (!tableExists(db, "tmux_snapshots")) {
        if (asJson) out(JSON.stringify({ snapshots: [] }));
        else out("No saved tmux snapshots yet.");
        return 0;
      }
      const store = new TmuxSnapshotStore(db);
      const snapshots = store.listSummaries(limit);
      if (asJson) {
        out(JSON.stringify({ snapshots }, null, 2));
        return 0;
      }
      if (snapshots.length === 0) {
        out("No saved tmux snapshots yet.");
        return 0;
      }
      out(`Saved tmux snapshots (${snapshots.length}):`);
      for (const snap of snapshots) {
        const aiPart = snap.aiCount > 0 ? `, ${snap.aiCount} AI` : "";
        const archPart = snap.archivedIgnored > 0 ? `, ignored ${snap.archivedIgnored} archived md-*` : "";
        out(
          `  ${snap.id}  ${formatLocalTimestamp(snap.createdAt)}  [${snap.reason}]  ` +
          `${snap.sessionCount} sessions · ${snap.windowCount} windows · ${snap.paneCount} panes${aiPart}${archPart}`
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === "save") {
    const db = openCliDatabase(dataDir, "readwrite")!;
    try {
      const store = new TmuxSnapshotStore(db);
      const paneMetadata = new PaneMetadataStore(db);
      const inspector = new TmuxCommandInspector(tmuxClient, { homeDir: deps.homeDir });
      const collector = new TmuxSnapshotCollector({
        store,
        inspector,
        getActiveProjectSessions: () => queryActiveProjectSessions(db),
        getArchivedWorkerWindowKeys: () => queryArchivedWorkerWindows(db)
      });
      const raw = paneMetadata.enrichRawState(await getRawTmuxState(0, {}, tmuxClient));
      const saved = await collector.captureNow(raw);
      if (!saved) {
        if (asJson) out(JSON.stringify({ snapshot: null, message: "No live tmux sessions to snapshot." }));
        else err("No live tmux sessions detected.");
        return 1;
      }
      if (asJson) {
        out(JSON.stringify({ snapshot: saved }, null, 2));
      } else {
        out(
          `Saved snapshot ${saved.id} (${formatLocalTimestamp(saved.createdAt)}): ` +
          `${saved.sessionCount} sessions · ${saved.windowCount} windows · ${saved.paneCount} panes`
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  // subcommand === "restore"
  const dryRun = Boolean(values["dry-run"]);
  const verbose = Boolean(values.verbose);
  const banner = !values["no-banner"];
  const snapshotId = typeof values.snapshot === "string" && values.snapshot.trim()
    ? values.snapshot.trim()
    : undefined;
  const sessionNames = typeof values.session === "string" && values.session.trim()
    ? values.session.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;

  const db = openCliDatabase(dataDir, dryRun ? "readonly" : "readwrite");
  if (!db) {
    err(`mandate tmux restore: no Mandate database found in ${dataDir}`);
    return 1;
  }

  try {
    if (!tableExists(db, "tmux_snapshots")) {
      err("mandate tmux restore: no saved tmux snapshots found.");
      return 1;
    }
    const store = new TmuxSnapshotStore(db);
    const paneMetadata = dryRun ? undefined : new PaneMetadataStore(db);
    const restoreService = new TmuxRestoreService({
      store,
      paneMetadata,
      tmuxClient,
      homeDir: deps.homeDir,
      userShellPath: deps.userShellPath
    });

    if (dryRun) {
      const plan = await restoreService.plan({ snapshotId, sessionNames, banner });
      if (!plan) {
        err(snapshotId ? `Snapshot "${snapshotId}" not found.` : "No saved tmux snapshots found.");
        return 1;
      }
      if (asJson) {
        out(JSON.stringify(plan, null, 2));
        return 0;
      }
      out(`Dry run — snapshot ${plan.snapshot.id} (${formatLocalTimestamp(plan.snapshot.createdAt)}):`);
      if (plan.sessions.length === 0) {
        out("  (no matching sessions in snapshot)");
        return 0;
      }
      for (const sess of plan.sessions) {
        const panes = sess.windows.reduce((sum, w) => sum + w.panes.length, 0);
        const aiCount = sess.windows.reduce(
          (sum, w) => sum + w.panes.filter((p) => p.commandKind === "ai").length,
          0
        );
        const status = sess.alreadyExists ? "skip (already exists)" : "would restore";
        const aiTag = aiCount > 0 ? ` · ${aiCount} AI` : "";
        out(`  ${sess.name}  [${status}]  ${sess.windows.length} windows · ${panes} panes${aiTag}`);
        if (verbose) {
          for (const win of sess.windows) {
            out(`    ${win.windowIndex}: ${win.name} (${win.panes.length} panes)`);
            for (const pane of win.panes) {
              const cmd = pane.resumeCommand || pane.lastCommand || "(idle shell)";
              out(`      .${pane.paneIndex}  ${pane.cwd}  —  ${cmd}`);
            }
          }
        }
      }
      return 0;
    }

    const result = await restoreService.restore({ snapshotId, sessionNames, banner });
    const hasFailures = result.sessions.some((s) => s.status === "failed");
    if (asJson) {
      out(JSON.stringify(result, null, 2));
      return hasFailures ? 1 : 0;
    }
    out(
      `Restored from ${result.snapshotId} (${formatLocalTimestamp(result.snapshotCreatedAt)}): ` +
      `${result.restoredSessions} session(s), ${result.restoredWindows} window(s), ${result.restoredPanes} pane(s)` +
      (result.skippedSessions > 0 ? ` · skipped ${result.skippedSessions} existing` : "")
    );
    for (const s of result.sessions) {
      if (s.status === "restored") {
        out(`  + ${s.name} (${s.windowsRestored} windows, ${s.panesRestored} panes)`);
      } else if (s.status === "skipped_exists") {
        out(`  = ${s.name} (already exists, skipped)`);
      } else {
        out(`  ! ${s.name} (failed: ${s.error ?? "unknown error"})`);
      }
    }
    if (result.restoredPanes > 0) {
      out(
        banner
          ? "No commands were auto-executed. Each pane displays its last command at the top."
          : "No commands were auto-executed."
      );
    }
    return hasFailures ? 1 : 0;
  } catch (error) {
    err(`mandate tmux restore: ${errorText(error)}`);
    return 1;
  } finally {
    db.close();
  }
}
