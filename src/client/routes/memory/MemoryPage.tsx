import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import type {
  MemoryBriefDto,
  MemoryBriefsResponse,
  MemoryDreamRunsResponse,
  MemoryEntriesResponse,
  MemoryEntryDto,
  MemoryStatsResponse
} from "@shared/api-contracts";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { errorText } from "@shared/error-text";
import { withParam } from "@/lib/url-params";
import { ActivityView } from "./dream/ActivityView";
import { runDreamNow } from "./dream/run-dream";
import { BrowseView } from "./BrowseView";
import { groupRunsIntoDreams, type DreamBatch } from "./dream/memory-run-model";
import { OverviewView } from "./OverviewView";
import { SkillsView } from "./skills/SkillsView";
import { MemoryShell } from "./MemoryShell";
import { memoryViewFromParam, paramForMemoryView, type MemoryView } from "./memory-views";
import { filtersFromParams, paramsForFilters, type MemoryFilters } from "./memory-filters";

/** Enough runs to reconstruct the most recent dream, which spans one per partition. */
const DREAM_SAMPLE = 12;
const OVERVIEW_LIST_SIZE = 3;
/** How often to re-read while a dream is in flight. Only ticks while one is
 *  running — showing "running" on a page that never updates is half a state. */
const RUNNING_POLL_MS = 10_000;

export function MemoryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = memoryViewFromParam(searchParams.get("view"));
  const filters = useMemo(() => filtersFromParams(searchParams), [searchParams]);

  const setView = (next: MemoryView) =>
    setSearchParams((prev) => withParam(prev, "view", paramForMemoryView(next)), { replace: true });

  const setFilters = (next: MemoryFilters) =>
    setSearchParams((prev) => paramsForFilters(prev, next), { replace: true });

  const overview = useOverviewData(view === "overview");
  // Refresh asks whichever view is showing to read again; Activity and Browse
  // also read project names from overview stats, so keep stats fresh with them.
  const [viewRefresh, setViewRefresh] = useState(0);
  const [childLoading, setChildLoading] = useState(false);

  const handleRefresh = () => {
    if (view === "overview") {
      void overview.reload();
      return;
    }
    setViewRefresh((n) => n + 1);
    if (view !== "skills") void overview.reload();
  };

  return (
    <MemoryShell
      view={view}
      setView={setView}
      refreshing={overview.loading || childLoading}
      onRefresh={handleRefresh}
    >
      {view === "overview" && (
        <OverviewView
          stats={overview.stats}
          briefs={overview.briefs}
          justLearned={overview.justLearned}
          lastDream={overview.lastDream}
          loading={overview.loading}
          running={overview.running}
          onRunDream={() => void overview.runDream()}
          dreamError={overview.dreamError}
          error={overview.error}
          onRetry={() => void overview.reload()}
        />
      )}
      {view === "activity" && (
        <ActivityView stats={overview.stats} refreshKey={viewRefresh} onLoadingChange={setChildLoading} />
      )}
      {view === "browse" && (
        <BrowseView
          filters={filters}
          setFilters={setFilters}
          stats={overview.stats}
          refreshKey={viewRefresh}
          onLoadingChange={setChildLoading}
        />
      )}
      {view === "skills" && <SkillsView refreshKey={viewRefresh} onLoadingChange={setChildLoading} />}
    </MemoryShell>
  );
}

/**
 * Everything the Overview reads, in one place.
 *
 * The stats also feed Browse's project-name lookup, so they load regardless of
 * which view is showing; the three sample lists only load for the view that
 * displays them.
 */
function useOverviewData(active: boolean) {
  const [stats, setStats] = useState<MemoryStatsResponse | null>(null);
  const [briefs, setBriefs] = useState<MemoryBriefDto[] | null>(null);
  const [justLearned, setJustLearned] = useState<MemoryEntryDto[]>([]);
  const [lastDream, setLastDream] = useState<DreamBatch | null>(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  /** Why the last Run now did not start, beside its button. */
  const [dreamError, setDreamError] = useState<string | null>(null);
  // Why the last read failed, until one succeeds.
  const [error, setError] = useState<string | null>(null);

  // Only the newest read answers: Refresh, Retry, Run now and the poll can
  // overlap, and an older one landing last must not undo a newer answer.
  const readSeq = useRef(0);
  const load = useCallback(
    async (withSamples: boolean, signal?: AbortSignal) => {
      const seq = ++readSeq.current;
      setLoading(true);
      try {
        const entries = (sort: string) =>
          // learned=1: the parts a dream split off are its doing, as in Activity.
          fetch(api.memoryEntries(`status=available&learned=1&sort=${sort}&limit=${OVERVIEW_LIST_SIZE}`), {
            signal
          }).then((res) => readJson<MemoryEntriesResponse>(res));

        const [statsPayload, created, runs, briefsPayload] = await Promise.all([
          fetch(api.memoryStats, { signal }).then((res) => readJson<MemoryStatsResponse>(res)),
          withSamples ? entries("created") : null,
          withSamples
            ? fetch(`${api.memoryDreamRuns}?limit=${DREAM_SAMPLE}`, { signal }).then((res) =>
                readJson<MemoryDreamRunsResponse>(res)
              )
            : null,
          withSamples
            ? fetch(api.memoryBriefs, { signal }).then((res) => readJson<MemoryBriefsResponse>(res))
            : null
        ]);
        if (seq !== readSeq.current) return;

        setStats(statsPayload);
        setError(null);
        if (created) setJustLearned(created.entries);
        if (runs) setLastDream(groupRunsIntoDreams(runs.runs)[0] ?? null);
        if (briefsPayload) setBriefs(briefsPayload.briefs);
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || seq !== readSeq.current) return;
        // The Overview keeps whatever it already had and says the read
        // failed; the tabs stay reachable either way.
        setError(errorText(err));
      } finally {
        if (seq === readSeq.current) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(active, controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [load, active]);

  // Poll only while something is actually running, so an idle page makes no
  // requests at all.
  const dreamRunning = Boolean(lastDream?.running);
  useEffect(() => {
    if (!dreamRunning) return;
    const controller = new AbortController();
    const id = window.setInterval(() => void load(active, controller.signal), RUNNING_POLL_MS);
    return () => {
      window.clearInterval(id);
      controller.abort();
    };
  }, [dreamRunning, load, active]);

  const runDream = useCallback(async () => {
    setRunning(true);
    setDreamError(null);
    try {
      const refused = await runDreamNow();
      await load(true);
      setDreamError(refused);
    } catch (err) {
      setDreamError(errorText(err));
    } finally {
      setRunning(false);
    }
  }, [load]);

  return {
    stats,
    briefs,
    justLearned,
    lastDream,
    loading,
    running,
    error,
    dreamError,
    runDream,
    reload: () => load(active)
  };
}
