import type { ApiErrorResponse } from "./common.js";
import type { CallCostDto, PriceMatchDto } from "./pricing.js";

export interface LlmCallQuery {
  limit?: number;
  before?: string | null;
  /** The id of the row `before` came from. Rows are ordered by
   *  (created_at, id), so without it a page boundary falling inside a group
   *  that shares a millisecond skips the rest of that group for good. */
  beforeId?: string | null;
  status?: string | null;
  purpose?: string | null;
  provider?: string | null;
  model?: string | null;
  scopeType?: string | null;
  /** A single UTC day, `YYYY-MM-DD`. */
  day?: string | null;
  /** "1" for the calls the runtime marked as a fallback attempt, "0" for the
   *  rest — the two halves of the breakdown's fallback cut. */
  fallback?: string | null;
  q?: string | null;
  /** A ledger role (`managers`, `personal_agent`, …): the calls By agent counted. */
  agent?: string | null;
  /** A preset: failed, slow (60 s or more), the Cache expired calls, succeeded calls with 0 cache read, or timers. */
  view?: LlmCallView | null;
  /** The page's window, for the views that answer a figure the Overview
   *  counted (Cache expired, Timers, an agent); ignored otherwise. */
  days?: number | null;
  /** The reader's time zone: `day` is their date. */
  tz?: string | null;
}

/** `held`: the tool-call review's calls that held a call back. */
export type LlmCallView = "failed" | "slow" | "expired" | "no_cache_read" | "timers" | "held";

/** Why a step paid for its prompt again; see the ledger's cache rows. */
export interface CacheVerdictDto {
  kind: ActivityCacheKind;
  /** From the previous call's end to this one's start: how long the thread sat. */
  idleMs: number;
  /** From the previous call's start to this one's start: what the cache's
   *  lifetime is measured against. */
  sinceStartMs: number;
  rewrittenTokens: number;
  /** Paid above reading the cache; null when the call's amount is not
   *  spend or its rates are not known. */
  extraMicros: number | null;
  lifetimeMs: number | null;
  /** What Mandate asked the provider to keep the cache for; null when it set none. */
  requestedLifetimeMs: number | null;
  /** What the previous call's response says it kept it for; null unreported. */
  writtenLifetimeMs: number | null;
  rebuildCause: "compaction" | "model" | null;
  previousModel: string | null;
}

/** Why a judgement's answer was not acted on: the thread stopped first (its
 *  stop ended the wait), a newer reply came first, the thread waits for the
 *  user's answer, a newer reply's verdict is kept, the thread was archived;
 *  for a memory repeat check, a stored memory it read changed meanwhile. */
export type JudgementNotUsed = "stopped" | "newer_reply" | "question_open" | "newer_verdict" | "archived" | "memory_changed";

/** The reply a manager check was about, and for a manager request check the
 *  request (the personal agent's handoff). Times are ISO. */
export interface ReplyJudgementSubjectDto {
  replySeq: number;
  replyAt: string;
  handoffId?: string;
  requestAt?: string;
}

/** The memory a memory repeat check was about: its text, and the ids of the
 *  stored memories it was read beside, the most like it first. */
export interface MemoryJudgementSubjectDto {
  memory: string;
  similar: string[];
}

/** What a judgement was about. */
export type JudgementSubjectDto = ReplyJudgementSubjectDto | MemoryJudgementSubjectDto;

/** What a judgement answered, kept in the metadata of the call that gave it
 *  as `judgement`: the options it had, the one it chose, a decision model's
 *  probabilities, what it was about, and why it was not acted on, if not. */
export interface JudgementRecordDto {
  options: string[];
  answer: string;
  probabilities?: Record<string, number>;
  subject: JudgementSubjectDto;
  notUsed?: JudgementNotUsed;
}

/** Who made a call and what it paid for, as Logs shows it. */
export interface LlmCallLedgerDto {
  role: string;
  threadTitle: string | null;
  /** The call belongs to a thread that has been deleted. */
  threadDeleted: boolean;
  /** The call belongs to a thread (titled or not, shown somewhere or not,
   *  deleted or not), rather than to an agent of no thread (the dream). */
  inThread: boolean;
  /** The wake group key (`messages`, `alarms`, …), when the call ran in a wake. */
  wakeKey: string | null;
  /** Where its thread is shown: a manager's thread, the personal agent, or a
   *  worker's tab in its manager's thread; null when nowhere. */
  link: { to: "thread"; threadId: string } | { to: "agent" } | { to: "worker"; threadId: string; workerId: string } | null;
  verdict: CacheVerdictDto | null;
}

/** A call's amount split by kind of token, the largest kinds first by fixed order. */
export interface TokenSplitDto {
  rows: Array<{ kind: "cache_write" | "cache_read" | "output" | "uncached_input"; tokens: number; micros: number }>;
}

interface LlmCallErrorSummaryDto {
  name?: string;
  message: string;
}

export interface LlmCallSummaryDto {
  id: string;
  purpose: string;
  scopeType: string | null;
  scopeId: string | null;
  provider: string;
  /** Stable provider connection id (`prv_...` or legacy key) when recorded. */
  providerId?: string | null;
  /** User-facing provider display name (resolved live, or snapshot if deleted). */
  providerName: string;
  model: string | null;
  baseURL: string | null;
  apiMode: string | null;
  metadata: Record<string, unknown> | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  status: string;
  error: LlmCallErrorSummaryDto | null;
  startedAt: string | null;
  finishedAt: string | null;
  latencyMs: number | null;
  /** Time to first token: elapsed to the provider's first output part. Null for
   *  a call it never answered, and for every call recorded before the column
   *  was added — nothing can backfill it. */
  ttftMs: number | null;
  createdAt: string;
  updatedAt: string;
  /** What it cost; null while it waits to be priced. */
  cost: CallCostDto | null;
  /** Role, thread, wake and cache verdict, on the list and detail routes. */
  ledger?: LlmCallLedgerDto;
}

export interface LlmCallDetailDto extends Omit<LlmCallSummaryDto, "error"> {
  usage: unknown;
  error: unknown;
  /** The service tier the provider said the call ran at, in its own word;
   *  null when it named none. Not the tier that was asked for. */
  serviceTier: string | null;
  /** For an Unpriced call: a catalog model its name looks like, to offer. */
  priceSuggestion: PriceMatchDto | null;
  /** Its amount by kind of token, on the detail route; null without rates. */
  tokenSplit?: TokenSplitDto | null;
}

export interface LlmCallsResponse {
  calls: LlmCallSummaryDto[];
  /** For a view that answers an Overview figure (Cache expired, Timers, an
   *  agent), on its first page: all its calls in the window, and for Cache
   *  expired what they paid on top of a cache read — the same figures the
   *  Overview shows. An older page (`before`) has none. */
  totals?: { calls: number; extraMicros: number | null };
  /** For `view=expired` on its first page when matching calls exist in the
   *  window but none use a fixed-lifetime cache protocol (`anthropic`):
   *  expiry cannot be determined, so the page explains why instead of
   *  reporting `0 calls`. */
  cacheExpiryUnavailable?: { protocols: string[] };
}

export type LlmCallDetailResponse = {
  call: LlmCallDetailDto;
} | ApiErrorResponse;

export interface ActivityDailyDto {
  date: string;
  calls: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Input tokens across calls that reported `cache_read_tokens` (non-null).
   *  Omitted on older payloads, where callers treat `inputTokens` as reported. */
  cacheReportedInputTokens?: number;
  /** Calls that reported `output_tokens` (non-null).
   *  Omitted on older payloads, where callers treat `outputTokens` as reported. */
  outputReportedCalls?: number;
  p50Ms: number;
  p95Ms: number;
}

/**
 * The dimensions the breakdown can group by, in the order the selector offers
 * them. `status` is deliberately absent: it is a column on every group
 * (`failed`), not a key — one row per purpose, not one per purpose × status.
 *
 * One list, and the type below is read off it rather than written beside it.
 * The client and the server each need the values at runtime — one to offer the
 * pills, one to validate `?group=` — and two hand-written lists over the same
 * union are both individually valid to TypeScript however far apart they drift:
 * the client would go on offering a dimension the server had stopped answering
 * for, silently serving the `model` cut under the other one's heading. Derived,
 * a dimension can only be added or removed here, and every `switch` and
 * `Record<ActivityGroupKey, …>` over it is then a completeness check.
 */
export const ACTIVITY_GROUP_KEYS = ["model", "purpose", "scopeType", "day", "fallback"] as const;

export type ActivityGroupKey = (typeof ACTIVITY_GROUP_KEYS)[number];

export interface ActivityGroupDto {
  /** Stable identity, and what a row click filters the log by. */
  key: string;
  /** What the reader sees. Equal to `key` for every dimension today; separate
   *  so a future dimension can render something the filter would not accept. */
  label: string;
  calls: number;
  failed: number;
  p50Ms: number;
  /** Time to first token at the 95th percentile, over the group's calls
   *  that recorded one; null when none did. */
  ttftP95Ms: number | null;
  /** The median answered call's output tokens per second of its whole
   *  time; null when no call answered with output. */
  tokensPerSecondP50: number | null;
  /** The whole prompt, cached part included. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Input tokens across calls that reported `cache_read_tokens` (non-null). */
  cacheReportedInputTokens?: number;
  /** Calls that reported `output_tokens` (non-null). */
  outputReportedCalls?: number;
  /** Most frequent first. Empty when the group had no failures. */
  reasons: Array<{ reason: string; calls: number }>;
  /** Reported and estimated spend, micro-dollars. */
  spendMicros: number;
  /** Some of that spend is an estimate rather than a reported charge. */
  spendEstimated: boolean;
  /** Calls with a spend amount (reported or estimated). */
  pricedCalls: number;
  unpricedCalls: number;
  /** Calls covered by a subscription plan. */
  includedCalls: number;
  /** Present when grouped by model: the connection name (null on legacy rows). */
  provider?: string | null;
  /** User-facing provider display name when grouped by model. */
  providerName?: string | null;
  /** Present when grouped by model: the model id. */
  model?: string | null;
}

/** One model present in the activity window, for the global model selector. */
export interface ActivityModelOptionDto {
  key: string;
  provider: string | null;
  /** User-facing provider display name (live, or snapshot if deleted). */
  providerName?: string | null;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

/** The window's spend. Included and Free calls are not spend; Unpriced ones
 *  are counted, never added as 0. */
export interface ActivitySpendDto {
  micros: number;
  reportedMicros: number;
  estimated: boolean;
  /** Calls with an amount (reported or estimated): with none, the total
   *  is not a figure to show. */
  pricedCalls: number;
  unpricedCalls: number;
  includedCalls: number;
  /** Calls not priced yet (older calls are priced in the background). */
  pendingCalls: number;
}

/** How a ledger row's money reads: spend when any of its calls cost
 *  something; else what its calls were (included in a plan, free, unpriced). */
export type LedgerMoneyKind = "spend" | "included" | "free" | "unpriced" | "none";

export interface ActivityLedgerDayDto {
  /** UTC day, as `daily` keys its days. */
  date: string;
  spendMicros: number;
  /** What the day's Cache expired calls paid above reading the cache. */
  expiredExtraMicros: number;
  /** Number of Cache expired calls on this day. */
  expiredCalls: number;
  /** Rewritten prompt tokens across the day's Cache expired calls. */
  expiredRewrittenTokens: number;
}

export interface ActivityAgentRowDto {
  /** A role key (`managers`, `personal_agent`, …) or
   *  `purpose:<id>` for a purpose no role names. */
  role: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  spendMicros: number;
  expiredExtraMicros: number;
  expiredCalls: number;
  money: LedgerMoneyKind;
}

export type ActivityCacheKind = "expired" | "miss" | "not_reused" | "rebuild";

export interface ActivityCacheRowDto {
  kind: ActivityCacheKind;
  calls: number;
  /** Of those, the calls whose extra is known (spend with rates): with none,
   *  the row's extra is unknown, not $0. */
  pricedCalls: number;
  /** Prompt tokens sent again that the cache could have served. */
  rewrittenTokens: number;
  /** Paid above reading them from the cache, on calls whose amount is spend. */
  extraMicros: number;
  /** For `not_reused`: the model family with the most extra (`gpt`). */
  topFamily: string | null;
}

export interface ActivityWakeRowDto {
  /** A wake group key (`messages`, `alarms`, …, `dream`, `manager_request_check`),
   *  or a wake reason no group names. */
  key: string;
  timer: boolean;
  runs: number;
  spendMicros: number;
  expiredExtraMicros: number;
  /** The roles among its runs, most spend first. */
  roles: string[];
  money: LedgerMoneyKind;
}

/** The Overview's money: where the window's spend went and what made it. */
export interface ActivityLedgerDto {
  /** The same length of time before the window; null when it had no spend. */
  previousSpendMicros: number | null;
  days: ActivityLedgerDayDto[];
  agents: ActivityAgentRowDto[];
  cache: {
    /** Expired, miss, not reused, rebuild, in that order; rows with no calls left out. */
    rows: ActivityCacheRowDto[];
    expiredWithinHour: number;
    medianExpiredIdleMs: number | null;
    /** Some call in the window wrote a 1-hour cache. */
    wrote1h: boolean;
  };
  tokens: {
    uncachedInputMicros: number;
    cacheReadMicros: number;
    cacheWriteMicros: number;
    outputMicros: number;
    reportedUnsplitMicros: number;
  };
  wakes: ActivityWakeRowDto[];
  /** The newest price data date among the window's estimates. */
  priceDataDate: string | null;
  /** Cache write over cache read for the Claude model with the most spend. */
  claudeWriteReadRatio: number | null;
}

/** Why a model's cache seal is paused. */
export type CacheSealFailure = "short_write" | "rewrote" | "output" | "errors" | "not_read" | "prefix_changed";

/** A model whose cache seal is paused, and when a seal is tried again. */
export interface CacheSealPauseDto {
  /** The stable connection id (`providerId`) where sealing is paused. */
  connection?: string;
  /** User-facing provider display name. */
  providerName?: string;
  model: string;
  failure: CacheSealFailure;
  /** ISO time a seal may go through again, as a try. */
  nextTryAt: string;
  /** The seal's output tokens, for an `output` failure. */
  outputTokens?: number;
}

/** A model's line in the day charts, or the rest of them as one. */
export interface ActivityTrendSeriesDto {
  key: string;
  label: string;
  /** The rest of the models, folded into one line. */
  others: boolean;
  /** How many models the line stands for: 1, or the rest's count. */
  models: number;
}

export interface ActivityTrendValueDto {
  key: string;
  calls: number;
  spendMicros: number;
  /** Null on a day with no call that recorded a first token. */
  ttftP95Ms: number | null;
  /** Failed calls as a percentage (0–100); null on a day with no call. */
  failedRate: number | null;
}

export interface ActivityTrendDto {
  series: ActivityTrendSeriesDto[];
  /** Every date the chart draws, oldest first, a value per series. */
  days: Array<{ date: string; values: ActivityTrendValueDto[] }>;
}

/** What the log can be filtered by: every model (behind its provider's
 *  name) and every purpose with a call, the most recently used first. */
export interface ActivityFilterOptionsResponse {
  models: Array<{ provider: string; providerName?: string; model: string | null }>;
  purposes: string[];
}

export interface ActivitySummaryResponse {
  days: number;
  /** The one day of the window this answer counts, when the reader picked one. */
  day?: string | null;
  /** Active model filter when the summary was narrowed to one provider + model. */
  filter?: { provider: string | null; providerName?: string | null; model: string } | null;
  /** Every model with calls in the window (unfiltered), sorted by total tokens desc. */
  models?: ActivityModelOptionDto[];
  ledger: ActivityLedgerDto;
  spend: ActivitySpendDto;
  daily: ActivityDailyDto[];
  /** The reader's dates the chart draws, oldest first: every date from the
   *  first with calls to today, silent ones included. The server cuts them,
   *  so the chart, a picked day and the log agree on where a day starts. */
  dates: string[];
  group: ActivityGroupKey;
  groups: ActivityGroupDto[];
  /** Grouped by day only: the three models with the most calls in the
   *  window, then the rest as one, day by day over `dates`. */
  trend?: ActivityTrendDto;
  /** The models whose cache seal is paused now, whatever the window. */
  cacheSeal?: { paused: CacheSealPauseDto[] };
}

export type ModelHealthStatus = "healthy" | "degraded" | "checking" | "paused";
export type ModelPauseKind = "quota" | "other";
export type ModelFailoverEventKind = "switch" | "return" | "paused" | "extended" | "recovered" | "resumed";
export type ModelFailoverEventGroup = "switch" | "status";

export type ActivityThreadLinkDto =
  | { to: "thread"; threadId: string }
  | { to: "agent" }
  | { to: "worker"; threadId: string; workerId: string };

/** Compact summary of one currently paused model, embedded in Activity Overview. */
export interface ActivityPausedModelNoticeDto {
  ref: string;
  label: string;
  until: string;
  kind: ModelPauseKind;
  reason?: string;
}

/** Live health entry for one configured routed (or actively paused/degraded) model. */
export interface ModelStatusDto {
  ref: string;
  label: string;
  status: ModelHealthStatus;
  routes: string[];
  kind?: ModelPauseKind;
  pausedUntil?: string;
  pausedAt?: string;
  reason?: string;
  failureCount?: number;
  failureThreshold?: number;
  quotaProbing?: boolean;
  /** True when paused by a configured low-quota threshold guard rather than a transient failure. */
  quotaGuarded?: boolean;
}

/** An active thread currently sticky-locked onto a fallback model. */
export interface StickyFallbackThreadDto {
  threadId: string;
  title: string;
  scope: "personal" | "manager" | "worker" | "side_chat";
  link: ActivityThreadLinkDto | null;
  fromRef: string | null;
  fromLabel: string | null;
  toRef: string;
  toLabel: string;
  updatedAt: string;
  reason: string | null;
}

/** Persisted model switch or pause/recovery lifecycle event. */
export interface ModelFailoverEventDto {
  id: string;
  kind: ModelFailoverEventKind;
  group: ModelFailoverEventGroup;
  createdAt: string;
  modelRef: string;
  modelLabel: string;
  fromRef: string | null;
  fromLabel: string | null;
  reason: string;
  detail: string | null;
  pauseKind: ModelPauseKind | null;
  durationMs: number | null;
  sticky: boolean;
  /** Stable thread/scope identifier when scoped (used to keep distinct threads with matching titles separate). */
  scopeId?: string | null;
  scopeLabel: string | null;
  link: ActivityThreadLinkDto | null;
}

export interface FailoverWindowSummaryDto {
  switches: number;
  pauses: number;
  mostPaused: { ref: string; label: string; count: number } | null;
}

export interface ActivityFailoverResponse {
  days: number;
  models: ModelStatusDto[];
  stickyThreads: StickyFallbackThreadDto[];
  events: ModelFailoverEventDto[];
  eventModels: Array<{ ref: string; label: string }>;
  pausedCount: number;
  /** Total events matching the window and filters (independent of page cursor/limit). */
  totalEvents: number;
  /** True when older matching events exist after the last entry in `events`. */
  hasMore: boolean;
  /** Window-level switch/pause counts across the selected `days` window. */
  summary?: FailoverWindowSummaryDto;
}

export interface ActivityFailoverPausesResponse {
  paused: ActivityPausedModelNoticeDto[];
}

export interface ActivityFailoverResumeRequest {
  modelRef: string;
}

export type ActivityFailoverResumeResponse =
  | { ok: true; resumed: boolean; modelRef: string }
  | ApiErrorResponse;
