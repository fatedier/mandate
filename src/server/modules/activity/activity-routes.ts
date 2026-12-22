import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import type { Config } from "../../config.js";
import type { ProviderConfig } from "../../config/types.js";
import type { SealPause } from "../agent/cache-seal/seal-ledger.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import type { PriceCatalog } from "../pricing/catalog.js";
import { priceMatchDto } from "../pricing/pricing-routes.js";
import { extendRequestTimeout } from "../../platform/http/request-timeout.js";
import type { LlmCallStore } from "./llm-call-store.js";
import {
  ACTIVITY_GROUP_KEYS,
  API_ROUTES,
  type ActivityFailoverPausesResponse,
  type ActivityFailoverResponse,
  type ActivityFailoverResumeResponse,
  type ActivityFilterOptionsResponse,
  type ActivityGroupKey,
  type ActivitySummaryResponse,
  type CacheSealPauseDto,
  type LlmCallDetailResponse,
  type LlmCallSummaryDto,
  type LlmCallView,
  type LlmCallsResponse
} from "../../../shared/api-contracts.js";
import { rollupInputs } from "./activity-rollup.js";
import { countCallsAway, expiredVerdictsAway, listFilterOptionsAway, matchingProtocolsAway, summarizeActivityAway } from "./activity-summary-away.js";
import { annotateCallDetail, annotateCalls, extraForCalls } from "./call-annotations.js";
import {
  buildModelStatusList,
  buildPausedModelNotices,
  formatFailoverModelLabel,
  listStickyFallbackThreads
} from "./failover-status.js";
import { FailoverEventStore } from "./failover-store.js";
import { sliceKeeperFor } from "./slice-keeper.js";

/** A day is the smallest window that still has a shape; ninety is as far back as
 *  the aggregate stays cheap enough to answer inline. */
const MIN_DAYS = 1;
const MAX_DAYS = 90;
const DEFAULT_DAYS = 30;
/** How long a reading of every stored call in a window may take before Bun
 *  closes its connection. Bun's own limit, 10 seconds without a byte sent,
 *  has been passed on a busy machine reading a cold database: the page then
 *  had no answer at all. */
const SLOW_ANSWER_SECONDS = 120;

export interface ActivityRoutesDeps {
  store: Pick<LlmCallStore, "listLlmCallSummaries" | "matchingLlmCallIds" | "getLlmCall">
    & Partial<Pick<LlmCallStore, "listLlmCallSummariesWithAnnotationPreload">>
    & { db: Database };
  priceData?: { catalog(): PriceCatalog };
  config?: Pick<Config, "models"> & Partial<Pick<Config, "agent">>;
  cacheSealPauses?: () => SealPause[];
  modelPauses?: ModelPauses;
  failoverEvents?: FailoverEventStore;
  threadModels?: {
    state(threadId: string): {
      default: { ref: string };
      override?: { ref: string } | null;
      stickyFallback?: { ref: string } | null;
    } | null;
  };
}

export function mountActivityRoutes(app: Hono, deps: ActivityRoutesDeps): void {
  const ledgerDeps = () => ({ catalog: deps.priceData?.catalog() ?? null, providers: deps.config?.models.providers ?? {} });

  app.get(API_ROUTES.activitySummary, async (c) => {
    extendRequestTimeout(c, SLOW_ANSWER_SECONDS);
    const keeper = sliceKeeperFor(deps.store.db);
    const catalog = deps.priceData?.catalog() ?? null;
    const providers = deps.config?.models.providers ?? {};
    // Worked out on a thread of its own: reading and weighing a month of
    // calls is too long to hold the server's thread for. The hours kept as
    // slices are read instead of their calls, unless they were found wrong.
    const modelParam = c.req.query("model")?.trim() || null;
    const rawProvider = c.req.query("provider");
    // Absent `provider` = wildcard across connections (null); explicit empty
    // `provider=` = legacy missing-connection bucket (""); non-empty = exact match.
    const providerParam = rawProvider === undefined ? null : rawProvider.trim();
    const modelFilter = modelParam ? { provider: providerParam, model: modelParam } : null;
    const answer = await summarizeActivityAway({
      dbPath: deps.store.db.filename,
      days: readDays(c.req.query("days")),
      group: readGroup(c.req.query("group")),
      now: Date.now(),
      zone: c.req.query("tz") ?? null,
      day: c.req.query("day") ?? null,
      modelFilter,
      providers,
      prices: catalog?.sources() ?? null,
      inputs: keeper.enabled ? rollupInputs(catalog, providers) : null
    });
    if (answer.fellBack !== null) keeper.off(answer.fellBack);
    // Written in later turns of the loop, once this answer is on its way.
    keeper.keep(answer.built);
    const resolveName = createProviderNameResolver(deps.store.db, providers);
    const response = {
      ...answer.result,
      ...(answer.result.filter
        ? {
            filter: {
              ...answer.result.filter,
              ...(answer.result.filter.provider
                ? { providerName: resolveName(answer.result.filter.provider) }
                : {})
            }
          }
        : {}),
      ...(answer.result.models
        ? {
            models: answer.result.models.map((opt) => ({
              ...opt,
              providerName: opt.provider ? resolveName(opt.provider) : null
            }))
          }
        : {}),
      groups: answer.result.groups.map((grp) => {
        if (answer.result.group !== "model" || !grp.provider) return grp;
        const providerName = resolveName(grp.provider);
        return {
          ...grp,
          providerName,
          label: `${providerName} / ${grp.model ?? ""}`
        };
      }),
      cacheSeal: {
        paused: (deps.cacheSealPauses?.() ?? []).map((pause): CacheSealPauseDto => ({
          connection: pause.connection,
          providerName: resolveName(pause.connection),
          model: pause.model,
          failure: pause.failure,
          nextTryAt: new Date(pause.nextTryAt).toISOString(),
          ...(pause.outputTokens !== undefined ? { outputTokens: pause.outputTokens } : {})
        }))
      }
    } satisfies ActivitySummaryResponse;
    return c.json(response);
  });

  // Every model and purpose the log can be filtered by: read over all
  // stored calls, so on the summary's thread too.
  app.get(API_ROUTES.activityFilterOptions, async (c) => {
    extendRequestTimeout(c, SLOW_ANSWER_SECONDS);
    const raw = await listFilterOptionsAway({ dbPath: deps.store.db.filename });
    const resolveName = createProviderNameResolver(deps.store.db, deps.config?.models.providers ?? {});
    const response: ActivityFilterOptionsResponse = {
      ...raw,
      models: raw.models.map((item) => ({
        ...item,
        providerName: item.provider ? resolveName(item.provider) : ""
      }))
    };
    return c.json(response);
  });

  app.get(API_ROUTES.activityCalls, async (c) => {
    const before = c.req.query("before") ?? null;
    const beforeId = c.req.query("beforeId") ?? null;
    const limit = Number(c.req.query("limit") || 20);
    const filters = readLlmCallFilters(c.req.query.bind(c.req));
    // The views that answer a figure the Overview counted keep to its
    // window; All, Failed and Slow list all history. Daily drill-downs from
    // the Overview pass `days` alongside `day` so the oldest day straddling
    // the rolling cutoff reconciles with the Overview row.
    const periodBound = filters.view === "expired" || filters.view === "timers" || filters.agent !== null;
    const daysParam = c.req.query("days");
    const windowBound = periodBound || (filters.day !== null && daysParam !== undefined);
    const since = windowBound ? new Date(Date.now() - readDays(daysParam) * 86_400_000).toISOString() : null;
    // Which steps expired takes every step of the window, read and judged,
    // and a view's count weighs a month of calls one by one: both on the
    // summary's thread, as on this one each held the server for up to a
    // fifth of a second.
    if (periodBound) extendRequestTimeout(c, SLOW_ANSWER_SECONDS);
    const expired = filters.view === "expired" && since ? await expiredVerdictsAway({ dbPath: deps.store.db.filename, since }) : null;
    const ids = expired ? [...expired.keys()] : null;
    const listed = deps.store.listLlmCallSummariesWithAnnotationPreload
      ? deps.store.listLlmCallSummariesWithAnnotationPreload(limit, { ...filters, before, beforeId, since, ids })
      : { calls: deps.store.listLlmCallSummaries(limit, { ...filters, before, beforeId, since, ids }), preloaded: undefined };
    const resolveName = createProviderNameResolver(deps.store.db, deps.config?.models.providers ?? {});
    const response: LlmCallsResponse = {
      calls: annotateCalls(deps.store.db, listed.calls, ledgerDeps(), listed.preloaded).map((call) => applyLiveProviderName(call, resolveName))
    };
    // The view's whole set under every filter on it, cursor aside: the
    // count and the extra describe the same calls. Shown from the first
    // page; an older page is only more rows.
    if (periodBound && !before) {
      if (expired) {
        const matching = deps.store.matchingLlmCallIds({ ...filters, since, ids });
        if (matching.length === 0) {
          const protocols = await matchingProtocolsAway({
            dbPath: deps.store.db.filename,
            filters: { ...filters, view: null, since, ids: null }
          });
          if (protocols.length > 0 && !protocols.includes("anthropic")) {
            response.cacheExpiryUnavailable = { protocols };
          } else {
            response.totals = { calls: 0, extraMicros: 0 };
          }
        } else {
          response.totals = { calls: matching.length, extraMicros: extraForCalls(deps.store.db, expired, matching, ledgerDeps()) };
        }
      } else {
        response.totals = { calls: await countCallsAway({ dbPath: deps.store.db.filename, filters: { ...filters, since, ids } }), extraMicros: null };
      }
    }
    return c.json(response);
  });

  app.get(API_ROUTES.activityCall, (c) => {
    const call = deps.store.getLlmCall(c.req.param("id"));
    if (!call) return c.json({ error: "not found" }, 404);
    // An Unpriced call offers what its name looks like, for the user to
    // confirm; at a plan's address the way forward is its Billing instead.
    const catalog = deps.priceData?.catalog();
    const suggestion = call.cost?.source === "unpriced" && call.model && catalog && !(call.baseURL && catalog.isPlanProvider(call.baseURL))
      ? catalog.suggest(call.model) : null;
    const detail = { ...call, priceSuggestion: suggestion ? priceMatchDto(suggestion) : null };
    const resolveName = createProviderNameResolver(deps.store.db, deps.config?.models.providers ?? {});
    const annotated = annotateCallDetail(deps.store.db, detail, ledgerDeps());
    const response = { call: applyLiveProviderName(annotated, resolveName) } satisfies LlmCallDetailResponse;
    return c.json(response);
  });

  app.get(API_ROUTES.activityFailoverPauses, (c) => {
    const providers = deps.config?.models.providers ?? {};
    const resolveName = createProviderNameResolver(deps.store.db, providers);
    const response = {
      paused: buildPausedModelNotices({
        modelPauses: deps.modelPauses,
        resolveProviderName: resolveName
      })
    } satisfies ActivityFailoverPausesResponse;
    return c.json(response);
  });

  app.get(API_ROUTES.activityFailover, (c) => {
    const days = readDays(c.req.query("days"));
    const rawType = c.req.query("type");
    const type: "all" | "switch" | "status" =
      rawType === "switch" || rawType === "status" ? rawType : "all";
    const modelRef = c.req.query("model")?.trim() || null;
    const rawLimit = Number(c.req.query("limit") ?? "");
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
    const before = c.req.query("before")?.trim() || null;
    const beforeId = c.req.query("beforeId")?.trim() || null;
    const providers = deps.config?.models.providers ?? {};
    const resolveName = createProviderNameResolver(deps.store.db, providers);
    const fullConfig = deps.config?.agent
      ? { models: deps.config.models, agent: deps.config.agent }
      : undefined;
    const personalAgentName = deps.config?.agent?.personalAgentName;
    const models = buildModelStatusList({
      config: fullConfig,
      modelPauses: deps.modelPauses,
      resolveProviderName: resolveName
    });
    const stickyThreads = listStickyFallbackThreads({
      db: deps.store.db,
      config: fullConfig,
      threadModels: deps.threadModels,
      personalAgentName,
      resolveProviderName: resolveName
    });
    const failoverStore = deps.failoverEvents ?? new FailoverEventStore(deps.store.db);
    const { events, eventModels, totalEvents, hasMore, summary } = failoverStore.list({
      days,
      type,
      modelRef,
      ...(limit !== undefined ? { limit } : {}),
      before,
      beforeId,
      personalAgentName,
      resolveLabel: (ref, fallback) => {
        const slash = ref.indexOf("/");
        if (slash > 0 && Object.hasOwn(providers, ref.slice(0, slash))) {
          return formatFailoverModelLabel(ref, resolveName);
        }
        return fallback;
      }
    });
    const pausedCount = models.filter((m) => m.status === "paused").length;
    const response = {
      days,
      models,
      stickyThreads,
      events,
      eventModels,
      pausedCount,
      totalEvents,
      hasMore,
      summary
    } satisfies ActivityFailoverResponse;
    return c.json(response);
  });

  app.post(API_ROUTES.activityFailoverResume, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" } satisfies ActivityFailoverResumeResponse, 400);
    }
    const modelRef =
      body && typeof body === "object" && !Array.isArray(body) && typeof (body as { modelRef?: unknown }).modelRef === "string"
        ? (body as { modelRef: string }).modelRef.trim()
        : "";
    if (!modelRef) {
      return c.json({ error: "modelRef is required" } satisfies ActivityFailoverResumeResponse, 400);
    }
    const resumed = deps.modelPauses?.clearModel(modelRef, { source: "manual" }) ?? false;
    return c.json({ ok: true, resumed, modelRef } satisfies ActivityFailoverResumeResponse);
  });
}

/** Resolves a provider's live display name from current config, falling back to
 *  the latest stored `llm_calls.provider_name` snapshot when the provider was deleted. */
function createProviderNameResolver(
  db: Database,
  providers: Record<string, ProviderConfig>
): (providerId: string | null | undefined, fallback?: string | null) => string {
  const cache = new Map<string, string>();
  const stmt = db.prepare(
    "select provider_name from llm_calls where provider_id = ? and provider_name is not null and provider_name <> '' order by created_at desc limit 1"
  );
  return (providerId, fallback) => {
    if (!providerId) return fallback ?? "";
    if (Object.hasOwn(providers, providerId)) {
      const live = providers[providerId]?.name?.trim();
      return live || providerId;
    }
    // Honor any non-empty per-call historical display-name snapshot (even when
    // it equals a legacy provider ID like "work") without polluting the shared
    // cache; reserve the latest-snapshot lookup for aggregate routes with no
    // call-specific snapshot.
    if (fallback?.trim()) return fallback.trim();
    const cached = cache.get(providerId);
    if (cached !== undefined) return cached;
    const row = stmt.get(providerId) as { provider_name: string } | null;
    const resolved = row?.provider_name?.trim() || fallback || providerId;
    cache.set(providerId, resolved);
    return resolved;
  };
}

function applyLiveProviderName<T extends Pick<LlmCallSummaryDto, "providerId" | "providerName" | "cost">>(
  call: T,
  resolveName: (providerId: string | null | undefined, fallback?: string | null) => string
): T {
  const providerName = resolveName(call.providerId, call.providerName);
  const cost = call.cost && call.cost.source === "reported"
    ? { ...call.cost, reportedBy: providerName }
    : call.cost;
  if (providerName === call.providerName && cost === call.cost) return call;
  return { ...call, providerName, cost };
}

/** Clamps to the supported window. Non-numeric input falls back to the default
 *  rather than clamping: `Math.min`/`Math.max` pass NaN straight through, and a
 *  NaN window reaches `new Date(NaN).toISOString()`, which throws. */
function readDays(raw: string | undefined): number {
  const parsed = Number(raw ?? "");
  if (!Number.isFinite(parsed) || parsed === 0) return DEFAULT_DAYS;
  return Math.max(MIN_DAYS, Math.min(MAX_DAYS, Math.floor(parsed)));
}

/** An unknown grouping is a stale link, not an error: answer the default rather
 *  than a 400 the page has no way to render. The allow-list is the shared one
 *  the selector is built from, so "the page offers it" and "this endpoint
 *  answers it" cannot come apart. */
function readGroup(raw: string | undefined): ActivityGroupKey {
  return (ACTIVITY_GROUP_KEYS as readonly string[]).includes(raw ?? "")
    ? (raw as ActivityGroupKey)
    : "model";
}

function readLlmCallFilters(query: (key: string) => string | undefined) {
  const rawProvider = query("provider");
  return {
    status: query("status") ?? null,
    purpose: query("purpose") ?? null,
    provider: rawProvider === undefined ? null : rawProvider.trim(),
    model: query("model") ?? null,
    // The three a breakdown row links by. Nothing on the log sets them from a
    // control, which is exactly why they have to be read here: their only route
    // in is the url.
    scopeType: query("scopeType") ?? null,
    day: query("day") ?? null,
    zone: query("tz") ?? null,
    fallback: query("fallback") ?? null,
    q: query("q") ?? null,
    agent: query("agent")?.trim() || null,
    view: (LLM_CALL_VIEWS as readonly string[]).includes(query("view") ?? "") ? (query("view") as LlmCallView) : null
  };
}

const LLM_CALL_VIEWS = ["failed", "slow", "expired", "no_cache_read", "timers", "held"] as const satisfies readonly LlmCallView[];
