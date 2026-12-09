import type { Database } from "bun:sqlite";
import type { SealFailure, SealLedgerRow, SealLedgerStore } from "./seal-ledger.js";

const VALID_FAILURES: ReadonlySet<string> = new Set<SealFailure>([
  "short_write",
  "rewrote",
  "output",
  "errors",
  "not_read",
  "prefix_changed"
]);

interface DbSealStateRow {
  connection: string;
  model: string;
  failures: number;
  active_since: number;
  error_streak: number;
  pause_failure: string | null;
  next_try_at: number | null;
  output_tokens: number | null;
  renewal_to_show: number;
}

/** SQLite-backed persistence for CacheSealLedger state. */
export class SqliteSealLedgerStore implements SealLedgerStore {
  constructor(private readonly db: Database) {}

  loadAll(): SealLedgerRow[] {
    const rows = this.db
      .prepare(
        `select connection, model, failures, active_since, error_streak,
                pause_failure, next_try_at, output_tokens, renewal_to_show
         from agent_cache_seal_state`
      )
      .all() as DbSealStateRow[];
    const out: SealLedgerRow[] = [];
    for (const row of rows) {
      if (typeof row.connection !== "string" || typeof row.model !== "string") continue;
      const pause =
        row.pause_failure !== null
        && VALID_FAILURES.has(row.pause_failure)
        && typeof row.next_try_at === "number"
        && Number.isFinite(row.next_try_at)
          ? {
              failure: row.pause_failure as SealFailure,
              nextTryAt: row.next_try_at,
              ...(typeof row.output_tokens === "number" && Number.isFinite(row.output_tokens)
                ? { outputTokens: row.output_tokens }
                : {})
            }
          : null;
      out.push({
        connection: row.connection,
        model: row.model,
        failures: typeof row.failures === "number" && Number.isFinite(row.failures) && row.failures >= 0 ? Math.trunc(row.failures) : 0,
        activeSince: typeof row.active_since === "number" && Number.isFinite(row.active_since) ? row.active_since : 0,
        errorStreak: typeof row.error_streak === "number" && Number.isFinite(row.error_streak) && row.error_streak >= 0 ? Math.trunc(row.error_streak) : 0,
        pause,
        renewalToShow: row.renewal_to_show === 1
      });
    }
    return out;
  }

  save(row: SealLedgerRow, now: number): void {
    this.db
      .prepare(
        `insert into agent_cache_seal_state (
           connection, model, failures, active_since, error_streak,
           pause_failure, next_try_at, output_tokens, renewal_to_show, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (connection, model) do update set
           failures = excluded.failures,
           active_since = excluded.active_since,
           error_streak = excluded.error_streak,
           pause_failure = excluded.pause_failure,
           next_try_at = excluded.next_try_at,
           output_tokens = excluded.output_tokens,
           renewal_to_show = excluded.renewal_to_show,
           updated_at = excluded.updated_at`
      )
      .run(
        row.connection,
        row.model,
        row.failures,
        row.activeSince,
        row.errorStreak,
        row.pause?.failure ?? null,
        row.pause?.nextTryAt ?? null,
        row.pause?.outputTokens ?? null,
        row.renewalToShow ? 1 : 0,
        now
      );
  }

  remove(connection: string, model: string): void {
    this.db
      .prepare("delete from agent_cache_seal_state where connection = ? and model = ?")
      .run(connection, model);
  }
}
