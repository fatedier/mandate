import type { Database } from "bun:sqlite";

export function initializeActivitySchema(db: Database): void {
  db.exec(`
    create table if not exists llm_calls (
      id text primary key,
      purpose text not null,
      scope_type text not null default '',
      scope_id text not null default '',
      provider text not null default '',
      model text not null default '',
      base_url text not null default '',
      api_mode text not null default '',
      usage_json text,
      metadata_json text,
      input_tokens integer,
      output_tokens integer,
      reasoning_tokens integer,
      cache_read_tokens integer,
      cache_write_tokens integer,
      status text not null,
      error_json text,
      started_at text not null,
      finished_at text,
      latency_ms integer,
      created_at text not null,
      updated_at text not null,
      -- Time to first token: how long the provider took to start answering,
      -- as opposed to how long the whole answer took. Null on calls from
      -- before it was measured; nothing can backfill it.
      ttft_ms integer,
      -- What a price needs and what it came to. Columns rather than metadata:
      -- retention reduces metadata_json after 90 days, and the Activity
      -- summary sums the amount in its scan without reading JSON.
      provider_id text,
      provider_name text,
      reported_cost_micros integer,
      reported_cost_field text,
      cache_write_1h_tokens integer,
      -- The 5-minute part of the same split: beside the 1-hour count it says
      -- how long the provider kept what a call wrote (null when it did not say).
      cache_write_5m_tokens integer,
      service_tier text,
      cost_micros integer,
      cost_source text,
      cost_api_micros integer,
      cost_ref text,
      cost_note text
    )
  `);
  // Existing databases created before `provider_id` was added get the column
  // in place so Activity queries and migrations can reference it unconditionally.
  const columns = db.prepare("pragma table_info(llm_calls)").all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === "provider_id")) {
    db.exec("alter table llm_calls add column provider_id text");
  }
  db.exec(
    "create index if not exists idx_llm_calls_purpose_created on llm_calls (purpose, created_at)"
  );
  // The log's model filter (filter-options.ts) and rare-provider lookups:
  // (provider_name, model, created_at) streams `group by provider_name, model`
  // directly from the covering index with no temp B-tree, avoiding table reads.
  db.exec(
    "create index if not exists idx_llm_calls_models on llm_calls (provider_name, model, created_at)"
  );
  // Covering index for grouping and filtering by stable provider_id.
  db.exec(
    "create index if not exists idx_llm_calls_provider_models on llm_calls (provider_id, model, created_at)"
  );
  // Covering expression index for PROVIDER_KEY_SQL (`coalesce(provider_id, provider_name)`):
  // trailing `provider_id, provider_name` keeps SQLite's grouped `max(created_at)`
  // in `listActivityFilterOptions` genuinely covering with zero table-column reads.
  db.exec(
    "create index if not exists idx_llm_calls_provider_key_models on llm_calls (coalesce(provider_id, provider_name), model, created_at, provider_id, provider_name)"
  );
  // Supplies O(log N) latest-snapshot lookup for deleted providers (`where provider_id = ? order by created_at desc limit 1`).
  db.exec(
    "create index if not exists idx_llm_calls_provider_created on llm_calls (provider_id, created_at desc) where provider_id is not null"
  );
  // Succeeded calls are >99% of the table and walk idx_llm_calls_created; only
  // running and failed rows warrant dedicated partial status indexes. Leading
  // `status` on the tiny running index wins combined filters (e.g. + purpose).
  db.exec(
    "create index if not exists idx_llm_calls_running on llm_calls (status, created_at, id) where status = 'running'"
  );
  db.exec(
    "create index if not exists idx_llm_calls_failed on llm_calls (created_at, id) where status not in ('succeeded', 'running')"
  );
  // A thread's succeeded calls newest first: shared by the compression gate's
  // latest-step lookup and window-verdicts' previous-anchor lookup.
  db.exec(
    "create index if not exists idx_llm_calls_thread_steps on llm_calls (scope_id, created_at, id) " +
    "where scope_type = 'agent_thread' and status = 'succeeded'"
  );
  // Every call newest first, as the Logs page lists them: the first page is
  // read in order, not by sorting every call there is.
  db.exec("create index if not exists idx_llm_calls_created on llm_calls (created_at, id)");
  // Logs filtered by model (without provider_name): reads matching calls in
  // reverse time order instead of scanning idx_llm_calls_created.
  db.exec("create index if not exists idx_llm_calls_model_created on llm_calls (model, created_at, id)");
  // The pricing pass's queue: calls not priced yet.
  db.exec("create index if not exists idx_llm_calls_unpriced on llm_calls (created_at) where cost_source is null");
  // The Unpriced calls by the time they were recorded: the last 30 days'
  // are priced again after the price data changes without reading every call.
  db.exec("create index if not exists idx_llm_calls_unpriced_recorded on llm_calls (created_at) where cost_source = 'unpriced'");
  // What the pricing pass saw last (settings per connection, the data
  // version) and the clears it still has to do.
  db.exec("create table if not exists pricing_seen (key text primary key, value text not null) without rowid");

  // Persisted model automatic failover switches and pause/recovery transitions,
  // surfaced in Activity -> Failover.
  db.exec(`
    create table if not exists model_failover_events (
      id text primary key,
      kind text not null,
      event_group text not null,
      model_ref text not null,
      model_label text not null,
      from_ref text,
      from_label text,
      reason text not null default '',
      detail text,
      pause_kind text,
      duration_ms integer,
      sticky integer not null default 0,
      scope_type text,
      scope_id text,
      scope_label text,
      created_at text not null
    )
  `);
  db.exec(
    "create index if not exists idx_model_failover_events_created on model_failover_events (created_at desc, id desc)"
  );
}
