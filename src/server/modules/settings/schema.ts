import type { Database } from "bun:sqlite";

/** Persistent application configuration tables:
 *  - `model_providers`: first-class provider entities keyed by immutable `prv_`
 *    IDs with Unicode case-insensitively unique mutable display names (`name_key`).
 *  - `app_settings`: section-keyed JSON documents for routing, agent, memory,
 *    voice, webSearch, notifications, and retention settings managed via API. */
export function initializeSettingsSchema(db: Database): void {
  db.exec(`
    create table if not exists model_providers (
      id text primary key,
      name text not null,
      name_key text not null,
      type text not null,
      config_json text not null,
      sort_order integer not null default 0,
      created_at text not null,
      updated_at text not null
    )
  `);
  db.exec(
    "create unique index if not exists idx_model_providers_name_key on model_providers (name_key)"
  );
  db.exec(
    "create index if not exists idx_model_providers_sort on model_providers (sort_order, created_at, id)"
  );
  db.exec(`
    create table if not exists app_settings (
      section text primary key,
      value_json text not null,
      updated_at text not null
    ) without rowid
  `);
  db.exec(`
    create table if not exists provider_quota_snapshots (
      provider_id text primary key,
      cache_fingerprint text not null,
      entry_json text not null,
      fetched_at_ms integer not null,
      updated_at text not null
    ) without rowid
  `);
  db.exec("update model_providers set type = 'custom' where lower(trim(type)) = 'openai-compatible'");
}
