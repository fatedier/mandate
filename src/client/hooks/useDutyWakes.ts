import { useEffect, useState } from "react";
import { apiPath } from "@/lib/api-base";
import { readJson } from "@/lib/api-json";
import { API_PATHS } from "@shared/api-contracts";
import type { DutyWakeEventDto, DutyWakesResponse } from "@shared/api/schedules";
import type { DutyThread } from "@/routes/duty/duty-timeline";
import { useManagerThreadsStore } from "@/store/manager-threads";

export interface DutyWakesState {
  events: DutyWakeEventDto[];
  complete24h: boolean;
  coveredSince: string | null;
  loaded: boolean;
}

const EMPTY_WAKES: DutyWakesState = { events: [], complete24h: true, coveredSince: null, loaded: true };

/** Recent woken and failed checks across active duty threads, refreshed
 *  automatically whenever a duty thread's schedule run, running state, or
 *  reported reply advances. */
export function useDutyWakes(threads: readonly DutyThread[]): DutyWakesState {
  const [state, setState] = useState<DutyWakesState>({ events: [], complete24h: true, coveredSince: null, loaded: false });
  const dutyReportRevision = useManagerThreadsStore((s) => s.dutyReportRevision);

  // Refetch whenever a thread's title, running state, report watermark, any
  // schedule's last run / outcome, or any duty report SSE revision changes
  // (including late non-`sent` reports recorded after a thread is already idle).
  const key = threads
    .map(
      (t) =>
        `${t.id}|${t.title}|${t.running ? 1 : 0}|${t.duty.reportedSeq ?? ""}|${t.duty.schedules
          .map((s) => `${s.id}@${s.name}@${s.lastRunAt ?? ""}@${s.lastOutcome ?? ""}`)
          .join(";")}`
    )
    .join("\n");

  useEffect(() => {
    if (!key) return;
    const abort = new AbortController();
    void fetch(apiPath(API_PATHS.dutyWakes()), { signal: abort.signal })
      .then((res) => readJson<DutyWakesResponse>(res))
      .then(
        (body) => {
          if (abort.signal.aborted) return;
          const events = Array.isArray(body?.events) ? body.events : [];
          const complete24h = typeof body?.complete24h === "boolean" ? body.complete24h : true;
          const coveredSince = typeof body?.coveredSince === "string" ? body.coveredSince : null;
          setState({ events, complete24h, coveredSince, loaded: true });
        },
        () => {
          if (abort.signal.aborted) return;
          setState((prev) => (prev.loaded ? prev : EMPTY_WAKES));
        }
      );
    return () => abort.abort();
  }, [key, dutyReportRevision]);

  return key ? state : EMPTY_WAKES;
}
