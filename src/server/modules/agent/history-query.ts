import type { Database } from "bun:sqlite";
import type {
  AgentMessage,
  AgentMessageContent,
  AgentMessageSource,
  AgentRole
} from "./agent-store.js";
import { redactForReader as redactText } from "./reader-redaction.js";
import { buildWordsQuery, historyWordsReady, queryTerms, wordKeyBounds } from "./history-words.js";
import type { ThreadScopeRow } from "./history-index.js";
import { escapeLike, normalizeNullableString } from "../../platform/text/sql-text.js";
import { limitToolText } from "./tool-result-format.js";
import { WorkerRecordStore, RECORD_SEARCH_LIMIT } from "../plans/record-store.js";
import type { SqlValue } from "../../platform/db/sql-value.js";
import { isModelOnlySource, MODEL_ONLY_SOURCES_SQL } from "../../../shared/agent-message-types.js";

export type ChatHistoryTimePreset = "last7d" | "last30d" | "last90d" | "projectLifetime" | "all";

export interface ChatHistoryTimeRangeInput {
  preset?: ChatHistoryTimePreset;
  since?: string;
  until?: string;
}

export interface ResolvedChatHistoryTimeRange {
  preset: ChatHistoryTimePreset;
  since: string | null;
  until: string | null;
}

/** A worker's task record a search found: by its worker and first line,
 *  with the lines holding the query's terms; memory_read opens it whole. */
export interface ChatHistoryRecord {
  id: string;
  worker: string;
  project: string;
  /** The record's last rewrite, YYYY-MM-DD. */
  updated: string;
  firstLine: string;
  lines: string[];
}

/** A thread a search found: whose it is, then how it matched. */
export type ChatHistoryThread = ChatHistoryThreadMeta & {
  /** Relative to the other results in this response only -- the signals behind
   *  it are normalized across the set, so it is not comparable across searches. */
  score: number;
  hitCount: number;
  hits: ChatHistoryHit[];
};

interface ChatHistoryThreadMetaBase {
  id: string;
  archivedAt: string | null;
  updatedAt: string;
}

/** Whose a thread is. A worker's is in its project; a manager's and the
 *  personal agent's are in none. */
export type ChatHistoryThreadMeta =
  | (ChatHistoryThreadMetaBase & { kind: "worker"; project: string; worker: { id: string; name: string } })
  | (ChatHistoryThreadMetaBase & { kind: "manager"; title: string | null })
  | (ChatHistoryThreadMetaBase & { kind: "personal" });

export interface ChatHistoryHit {
  messageId: string;
  seq: number;
  role: AgentRole;
  source: AgentMessageSource;
  createdAt: string;
  snippet: string;
  redactions: string[];
}

export interface ChatHistoryReadMessage {
  messageId: string;
  seq: number;
  role: AgentRole;
  source: AgentMessageSource;
  createdAt: string;
  content: { type: string; text: string; redactions: string[]; truncated?: boolean };
}

export interface SearchEntryRow {
  id: string;
  message_id: string;
  thread_id: string;
  seq: number;
  role: string;
  source: string;
  content_text: string;
  tool_names_json: string | null;
  redaction_flags_json: string | null;
  message_created_at: string;
  /** bm25 from the FTS path, `null` from the LIKE path. LIKE has no notion of
   *  relevance, and `null` says so -- a numeric stand-in would be compared
   *  against real bm25 values as if it meant something. */
  rank?: number | null;
}

/** One scope's search: what searchRows and its FTS and LIKE paths take. */
export interface SearchRowQuery {
  query: string;
  /** A project's worker threads, or with null the threads outside any
   *  project: managers' and the personal agent's. */
  projectId: string | null;
  workerId: string | null;
  threadId: string | null;
  timeRange: ResolvedChatHistoryTimeRange;
  includeArchived: boolean;
  excludedThreads: Set<string>;
  limit: number;
}

/** A search's reads: the task records (none when the search names a thread)
 *  and the chats, one query per scope. Cloned to a worker as they are. */
export interface SearchReads {
  records: RecordReadQuery | null;
  rows: SearchRowQuery[];
}

/** What they found: the records, and the chats' rows in the order asked. */
export interface SearchFound {
  records: ChatHistoryRecord[];
  rows: SearchEntryRow[];
}

/** Which records a caller may see: its project's, or with no project named
 *  every project's (archived ones only when asked). */
export interface RecordReadQuery {
  query: string;
  projectId: string | null;
  workerId: string | null;
  includeArchived: boolean;
  excludeWorkerId: string | null;
  since: string | null;
  until: string | null;
}

/** Relevance given to a group that came from the LIKE fallback, on the [0, 1]
 *  scale scoreThreads normalizes onto. Also given to *every* group in a mixed set
 *  whose ranked groups share a single quality value, because a lone bm25 has
 *  nothing in that set it can be placed against -- see scoreThreads.
 *
 *  Which retrieval path answered is not a quality signal -- it is whether that
 *  half's index matched by word; a half where nothing did falls back to LIKE.
 *  Sinking LIKE groups would systematically punish whichever half fell back;
 *  floating them to the top would hand them a free win. 0.5 is the neutral
 *  midpoint, and needs no calibration against any corpus. */
const LIKE_MATCH_RELEVANCE = 0.5;

/** Whose a thread is, as a search and a read name it. */
export function threadMetaOf(row: ThreadScopeRow): ChatHistoryThreadMeta {
  const base = { id: row.thread_id, archivedAt: row.thread_archived_at, updatedAt: row.thread_updated_at };
  if (row.scope === "worker") {
    if (!row.worker_id || !row.worker_name || !row.project_name) throw historyError("thread_not_found", "thread not found");
    return { ...base, kind: "worker", project: row.project_name, worker: { id: row.worker_id, name: row.worker_name } };
  }
  if (row.scope === "personal") return { ...base, kind: "personal" };
  return { ...base, kind: "manager", title: row.thread_title };
}

export function serializeReadMessage(
  message: AgentMessage,
  opts: { includeTools: boolean; maxChars: number }
): ChatHistoryReadMessage | null {
  if (message.role === "system" || isModelOnlySource(message.source)) {
    return null;
  }
  const serialized = serializeReadContent(message.content, opts);
  if (!serialized) return null;
  return {
    messageId: message.id,
    seq: message.seq,
    role: message.role,
    source: message.source,
    createdAt: message.createdAt,
    content: serialized
  };
}

function serializeReadContent(
  content: AgentMessageContent,
  opts: { includeTools: boolean; maxChars: number }
): ChatHistoryReadMessage["content"] | null {
  switch (content.type) {
    case "text": {
      const redacted = redactText(content.text);
      const limited = limitToolText(redacted.text, opts.maxChars);
      const flags = [...redacted.flags];
      if (content.attachments?.length) flags.push("attachments_filtered");
      return {
        type: "text",
        text: limited.text,
        redactions: flags,
        ...(limited.truncated ? { truncated: true } : {})
      };
    }
    case "assistant": {
      const text = content.text ?? "";
      const redacted = redactText(text);
      const limited = limitToolText(redacted.text, opts.maxChars);
      const flags = [...redacted.flags];
      if (content.toolCalls?.length) flags.push("tool_args_filtered");
      return {
        type: "assistant",
        text: limited.text,
        redactions: flags,
        ...(limited.truncated ? { truncated: true } : {})
      };
    }
    case "summary": {
      const redacted = redactText(content.summary);
      const limited = limitToolText(redacted.text, opts.maxChars);
      return {
        type: "summary",
        text: limited.text,
        redactions: redacted.flags,
        ...(limited.truncated ? { truncated: true } : {})
      };
    }
    case "tool_result": {
      if (!opts.includeTools) return null;
      const value = content.isError
        ? `tool ${content.toolName} error: ${content.error ?? "error"}`
        : `tool ${content.toolName} result omitted`;
      const safe = content.isError ? redactText(value) : { text: value, flags: ["tool_payload_filtered"] };
      const limited = limitToolText(safe.text, opts.maxChars);
      return {
        type: "tool_result",
        text: limited.text,
        redactions: safe.flags,
        ...(limited.truncated ? { truncated: true } : {})
      };
    }
    case "wake_failure":
      return null;
  }
}

export function resolveTimeRange(input: ChatHistoryTimeRangeInput | undefined): ResolvedChatHistoryTimeRange {
  const preset = input?.preset ?? "last90d";
  if (!isTimePreset(preset)) throw historyError("time_range_invalid", "unknown time range preset");
  const until = normalizeIso(input?.until, "until");
  const explicitSince = normalizeIso(input?.since, "since");
  let since = explicitSince;
  const now = new Date();
  const presetSince = relativePresetSince(preset, now);
  if (presetSince) {
    since = since && since > presetSince ? since : presetSince;
  }
  // A range the caller set backwards is refused. An until before the preset's
  // own start leaves no chats to search (chatsOutOfRange), and the records,
  // which no preset bounds, still answer.
  if (explicitSince && until && explicitSince > until) {
    throw historyError("time_range_invalid", "timeRange since must be before until");
  }
  return { preset, since, until };
}

function relativePresetSince(preset: ChatHistoryTimePreset, now: Date): string | null {
  if (preset === "last7d") return new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
  if (preset === "last30d") return new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
  if (preset === "last90d") return new Date(now.getTime() - 90 * 24 * 3600 * 1000).toISOString();
  return null;
}

/** projectLifetime starts at the project's creation; with no project named
 *  it does not narrow. */
export function withProjectLifetimeSince(
  timeRange: ResolvedChatHistoryTimeRange,
  projectCreatedAt: string | null
): ResolvedChatHistoryTimeRange {
  if (timeRange.preset !== "projectLifetime" || projectCreatedAt === null) return timeRange;
  const createdAt = normalizeIso(projectCreatedAt, "since");
  if (!createdAt) throw historyError("time_range_invalid", "project createdAt is invalid");
  const since = timeRange.since && timeRange.since > createdAt
    ? timeRange.since
    : createdAt;
  if (timeRange.until && since > timeRange.until) {
    throw historyError("time_range_invalid", "effective projectLifetime range is empty");
  }
  return { ...timeRange, since };
}

function isTimePreset(value: string): value is ChatHistoryTimePreset {
  return value === "last7d"
    || value === "last30d"
    || value === "last90d"
    || value === "projectLifetime"
    || value === "all";
}

export function normalizeIso(value: unknown, field: "since" | "until"): string | null {
  const normalized = normalizeNullableString(value);
  if (!normalized) return null;
  const time = Date.parse(normalized);
  if (!Number.isFinite(time)) throw historyError("time_range_invalid", `${field} must be an ISO timestamp`);
  return new Date(time).toISOString();
}

export function resolveRequestedProjectId(
  caller: { scope: "worker" | "manager"; projectId: string | null },
  requested: string | null | undefined
): string | null {
  const normalized = normalizeNullableString(requested);
  if (caller.scope === "worker") {
    if (normalized) {
      throw historyError(
        "project_out_of_scope",
        "workers must omit projectId; current project scope is applied automatically"
      );
    }
    if (!caller.projectId) throw historyError("project_not_found", "caller project not found");
    return caller.projectId;
  }
  // Naming no project searches the threads outside the projects and every
  // project's task records (searchRecordRows).
  return normalized;
}

export function readableMessageSqlFilter(includeTools: boolean): string {
  // The model-only sources, excluded before the window is cut so they never
  // take a slot a visible message should have.
  const where = ["and m.role != 'system'", `and m.source not in (${MODEL_ONLY_SOURCES_SQL})`];
  if (!includeTools) where.push("and m.role != 'tool'");
  return where.join(" ");
}

/** Maps one signal onto [0, 1] across the whole result set, so its weight in
 *  scoreThreads is its real influence rather than a nominal one. */
function normalizeSpan(values: number[]): (value: number) => number {
  const finite = values.filter((value) => Number.isFinite(value));
  const lo = Math.min(...finite);
  const hi = Math.max(...finite);
  // One distinct value carries no ordering information, so no group is worse
  // than any other on this signal.
  if (finite.length === 0 || hi === lo) return () => 1;
  // A value carrying no signal is contained rather than left to poison the whole
  // set: NaN propagates through every comparison once it enters the span. It
  // lands at the bottom of a real span; where the finite span is degenerate the
  // branch above has already tied every group, which distinguishes nobody.
  return (value) => (Number.isFinite(value) ? (value - lo) / (hi - lo) : 0);
}

/** Scores every group against the others in the same result set. Pure: the
 *  three signals are relative to this set, so nothing here reads the clock. */
export function scoreThreads(
  groups: Array<{ id: string; entries: SearchEntryRow[] }>
): Map<string, number> {
  const signals = groups.map((group) => {
    const ranked = group.entries.filter((entry) => entry.rank !== null && entry.rank !== undefined);
    return {
      id: group.id,
      // bm25 is negative and a better match is more negative, so the magnitude
      // of the best rank is this group's match quality. An unranked group came
      // from the LIKE fallback and carries no quality signal at all.
      quality: ranked.length > 0
        ? Math.abs(Math.min(...ranked.map((entry) => Number(entry.rank))))
        : null,
      hits: group.entries.length,
      // The "" seed cannot survive the reduce: a group exists only because a row
      // was pushed into it, and message_created_at is not null.
      newest: group.entries.reduce(
        (best, entry) => (entry.message_created_at > best ? entry.message_created_at : best),
        ""
      )
    };
  });

  const qualities = signals
    .map((signal) => signal.quality)
    .filter((quality): quality is number => quality !== null);
  const normQuality = normalizeSpan(qualities);
  // A degenerate span collapses to a constant, and a constant is free of ordering
  // effect only when *every* group shares it. Two separate reasons let quality
  // stand, so they are named separately:
  const hasComparableQualities = new Set(qualities).size > 1;
  // ...either there are two values to compare, or there is no group sitting off
  // the scale to be compared against. Where a lone ranked group shares the set
  // with unranked ones, neither holds: it would take the span's ceiling while
  // every unranked group sat at LIKE_MATCH_RELEVANCE, handing it the win whatever
  // its bm25 -- the mirror image of the free win LIKE_MATCH_RELEVANCE avoids. Applied
  // here rather than inside normalizeSpan, which hits and recency share: nothing
  // sits off *their* scales, so a degenerate span there ties every group at once.
  const everyGroupRanked = qualities.length === signals.length;
  const qualityDiscriminates = hasComparableQualities || everyGroupRanked;
  const normHits = normalizeSpan(signals.map((signal) => signal.hits));
  const normNewest = normalizeSpan(signals.map((signal) => Date.parse(signal.newest)));

  const scores = new Map<string, number>();
  for (const signal of signals) {
    const relevance = signal.quality === null || !qualityDiscriminates
      ? LIKE_MATCH_RELEVANCE
      : normQuality(signal.quality);
    scores.set(
      signal.id,
      relevance * 0.72 + normHits(signal.hits) * 0.2 + normNewest(Date.parse(signal.newest)) * 0.08
    );
  }
  return scores;
}

export function capSearchResults(results: ChatHistoryThread[], maxChars: number) {
  let chars = 0;
  const capped: ChatHistoryThread[] = [];
  let truncated = false;
  for (const result of results) {
    const nextChars = JSON.stringify(result).length;
    if (chars + nextChars > maxChars) {
      truncated = true;
      break;
    }
    capped.push(result);
    chars += nextChars;
  }
  return { results: capped, charCount: chars, truncated };
}

export function makeSnippet(text: string): string {
  return limitToolText(text.replace(/\s+/g, " ").trim(), 700).text;
}

export function boundedInt(value: unknown, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(parsed)));
}

export function historyError(code: string, message: string): Error {
  const err = new Error(`${code}: ${message}`);
  (err as Error & { code?: string }).code = code;
  return err;
}

// The search's reads: functions of a connection, so the server's thread or a
// worker of their own (history-search-away.ts) can run them.

function searchRows(db: Database, input: SearchRowQuery): SearchEntryRow[] {
  // The words index once a first pass of it has ended; by text in between.
  const fts = historyWordsReady(db) ? buildWordsQuery(input.query) : "";
  const rows = fts ? searchRowsWords(db, { ...input, fts }) : [];
  if (rows.length > 0) return rows;
  return searchRowsLike(db, input);
}

/** The words index, read within the time range's rowids: rowids run in
 *  time, so the index visits only the range's rows. */
function searchRowsWords(db: Database, input: SearchRowQuery & { fts: string }): SearchEntryRow[] {
  const filter = searchSqlFilter(input);
  const [low, high] = wordKeyBounds(input.timeRange);
  try {
    return db.prepare(`
      select e.*, bm25(agent_message_search_words) as rank
      from agent_message_search_words
      join agent_message_search_word_keys k on k.word_rowid = agent_message_search_words.rowid
      join agent_message_search_entries e indexed by idx_agent_message_search_entries_place on e.id = k.entry_id
      join agent_threads t on t.id = e.thread_id
      left join workers wk on t.scope = 'worker' and wk.id = t.scope_id
      left join projects p on p.id = wk.project_id
      where agent_message_search_words match ?
        and agent_message_search_words.rowid between ? and ?
        ${filter.where}
      order by rank asc, e.message_created_at desc
      limit ?
    `).all(input.fts, low, high, ...filter.params, input.limit) as SearchEntryRow[];
  } catch {
    return [];
  }
}

/** Nothing matched by word: each term looked for as text (the whole query
 *  when it has none), newest first. */
function searchRowsLike(db: Database, input: SearchRowQuery): SearchEntryRow[] {
  const terms = queryTerms(input.query);
  const found = new Map<string, SearchEntryRow>();
  for (const term of terms.length > 0 ? terms : [input.query]) {
    for (const row of searchRowsLikeText(db, input, term)) if (!found.has(row.id)) found.set(row.id, row);
  }
  return [...found.values()]
    .sort((a, b) => b.message_created_at.localeCompare(a.message_created_at))
    .slice(0, input.limit);
}

function searchRowsLikeText(db: Database, input: SearchRowQuery, text: string): SearchEntryRow[] {
  const filter = searchSqlFilter(input);
  // A text match reads each row's text: only the place's threads' rows,
  // found by thread, so another project's rows are never read.
  const place = input.projectId === null
    ? { sql: "select id from agent_threads where scope in ('manager', 'personal')", params: [] as SqlValue[] }
    : { sql: "select t.id from agent_threads t join workers w on w.id = t.scope_id where t.scope = 'worker' and w.project_id = ?", params: [input.projectId] as SqlValue[] };
  return db.prepare(`
    select e.*, null as rank
    from agent_message_search_entries e
    join agent_threads t on t.id = e.thread_id
    left join workers wk on t.scope = 'worker' and wk.id = t.scope_id
    left join projects p on p.id = wk.project_id
    where e.thread_id in (${place.sql})
      and e.content_text like ? escape '\\'
      ${filter.where}
    order by e.message_created_at desc
    limit ?
  `).all(...place.params, `%${escapeLike(text)}%`, ...filter.params, input.limit) as SearchEntryRow[];
}

function searchSqlFilter(input: Omit<SearchRowQuery, "query" | "limit">) {
  // Exactly one place, read from the message's thread: a project's worker
  // threads (their worker and project must still exist), or the threads
  // outside the projects. A worker caller's place is always its project.
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (input.projectId === null) {
    where.push("and t.scope in ('manager', 'personal')");
  } else {
    where.push("and t.scope = 'worker' and wk.project_id = ? and p.id is not null");
    params.push(input.projectId);
  }
  if (input.workerId) {
    where.push("and t.scope_id = ?");
    params.push(input.workerId);
  }
  if (input.threadId) {
    where.push("and e.thread_id = ?");
    params.push(input.threadId);
  }
  if (input.timeRange.since) {
    where.push("and e.message_created_at >= ?");
    params.push(input.timeRange.since);
  }
  if (input.timeRange.until) {
    where.push("and e.message_created_at <= ?");
    params.push(input.timeRange.until);
  }
  if (!input.includeArchived) {
    where.push("and t.archived_at is null and wk.archived_at is null and p.archived_at is null");
  }
  if (input.excludedThreads.size > 0) {
    where.push(`and e.thread_id not in (${Array.from(input.excludedThreads).map(() => "?").join(",")})`);
    params.push(...Array.from(input.excludedThreads));
  }
  return { where: ` ${where.join(" ")}`, params };
}

export function runSearchReads(db: Database, reads: SearchReads): SearchFound {
  return {
    records: reads.records ? searchRecordRows(db, reads.records) : [],
    rows: reads.rows.flatMap((query) => searchRows(db, query))
  };
}

function searchRecordRows(db: Database, input: RecordReadQuery): ChatHistoryRecord[] {
  const projects = db.prepare(`select id, name, archived_at from projects`).all() as Array<{ id: string; name: string; archived_at: string | null }>;
  const nameOf = new Map(projects.map((p) => [p.id, p.name]));
  // A named project is checked again here: the search was planned on the
  // server's connection, and the project may have been archived since.
  const projectIds = projects
    .filter((p) => input.projectId === null || p.id === input.projectId)
    .filter((p) => input.includeArchived || !p.archived_at)
    .map((p) => p.id);
  return new WorkerRecordStore(db).search({
    query: input.query,
    projectIds,
    workerId: input.workerId,
    excludeWorkerId: input.excludeWorkerId,
    since: input.since,
    until: input.until,
    limit: RECORD_SEARCH_LIMIT
  }).map((hit) => ({
    id: hit.id,
    worker: hit.workerName,
    project: nameOf.get(hit.projectId) ?? hit.projectId,
    updated: hit.updatedAt.slice(0, 10),
    firstLine: hit.firstLine,
    lines: hit.lines
  }));
}
