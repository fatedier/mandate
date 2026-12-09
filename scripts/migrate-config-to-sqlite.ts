import {
  migrateDataDirToSqlite,
  type MigrationResult
} from "../src/server/app/migrate-config-to-sqlite.js";

export const MIGRATE_CLI_USAGE = [
  "Usage: bun scripts/migrate-config-to-sqlite.ts [--data-dir <dir>] [--dry-run] [--no-backup]",
  "",
  "Migrates Mandate application settings and providers from config.json into mandate.db,",
  "assigning immutable prv_ provider IDs and trimming config.json to bootstrap keys only.",
  "Stop any running Mandate server for the target data directory before running."
].join("\n");

export interface ParsedMigrateArgs {
  dataDir?: string;
  dryRun: boolean;
  backup: boolean;
  help: boolean;
}

export function parseMigrateArgs(argv: readonly string[]): ParsedMigrateArgs {
  let dataDir: string | undefined;
  let dryRun = false;
  let backup = true;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-backup") {
      backup = false;
    } else if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (!next || !next.trim() || next.startsWith("--")) {
        throw new Error("--data-dir requires a non-empty directory path");
      }
      dataDir = next;
      i += 1;
    } else if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (!value.trim()) {
        throw new Error("--data-dir requires a non-empty directory path");
      }
      dataDir = value;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dataDir, dryRun, backup, help };
}

export function formatMigrationSummary(result: MigrationResult): string {
  const lines: string[] = [];
  const mode = result.dryRun ? "DRY RUN" : "MIGRATED";
  lines.push(`[${mode}] dataDir: ${result.dataDir}`);
  if (result.alreadyMigrated) {
    lines.push("Status: already migrated (no changes needed).");
    return lines.join("\n");
  }
  if (result.backupDir) {
    lines.push(`Backup: ${result.backupDir}`);
  }
  lines.push(`Providers (${result.providers.length}):`);
  for (const p of result.providers) {
    const arrow = p.oldId === p.newId ? `${p.newId} (kept)` : `${p.oldId} -> ${p.newId}`;
    lines.push(`  - ${arrow} [type=${p.type}, name="${p.displayName}"]`);
  }
  lines.push(
    `App sections written (${result.files.appSectionsWritten.length}): ${result.files.appSectionsWritten.join(", ") || "none"}`
  );
  lines.push(
    `Files: config.json trimmed=${result.files.configJsonTrimmed}, auth.json updated=${result.files.authJsonUpdated}, kilo-model-apis.json updated=${result.files.kiloModelApisUpdated}`
  );
  lines.push("SQLite rows updated:");
  for (const [table, count] of Object.entries(result.tables)) {
    lines.push(`  - ${table}: ${count}`);
  }
  return lines.join("\n");
}

export async function runMigrateCli(
  argv: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  try {
    const opts = parseMigrateArgs(argv);
    if (opts.help) {
      stdout(MIGRATE_CLI_USAGE);
      return 0;
    }
    const result = await migrateDataDirToSqlite({
      dataDir: opts.dataDir,
      dryRun: opts.dryRun,
      backup: opts.backup
    });
    stdout(formatMigrationSummary(result));
    return 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  const code = await runMigrateCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
