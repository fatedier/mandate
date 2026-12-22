/**
 * A message that is not an idle-compaction maintenance row (the idle summary
 * or its accompanying idle-compaction model-switch return notice), as SQL over
 * agent_messages' own columns: such rows move no thread up the list, count as
 * no worker's use of its project, and restart no retention's silence. It uses
 * the row's own columns, so it rides any `(thread_id, seq)` walk; no table it
 * is joined with has a `source` or `content`. The coalesce keeps a row with no
 * matching JSON field in (a NULL would turn the whole `not` NULL).
 */
export const NOT_IDLE_SUMMARY =
  "not ((source = 'compression' and coalesce(json_extract(content, '$.trigger'), '') = 'idle') or (source = 'model-switch' and coalesce(json_extract(content, '$.metadata.modelSwitch.idle'), 0) = 1))";
