import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Fold } from "@/components/Fold";
import { ChevronRight, CircleHelp } from "lucide-react";
import { foldSteps } from "@shared/plan-text";
import { planRounds } from "@shared/plan-rounds";
import { planProgress } from "@shared/worker-state";
import { remoteWebBase } from "@shared/git-web";
import { Section } from "@/components/Section";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { errorText } from "@shared/error-text";
import { fetchPlanHistory, useWorkerPlan, useWorkerPlansStore } from "@/store/worker-plans";
import {
  PLAN_HISTORY_DEFAULT_LIMIT,
  PLAN_HISTORY_MAX_LIMIT,
  type PlanRoundDto
} from "@shared/api/plans";
import { useWorkerWakeActive } from "@/store/wake-activity";
import { useWorkItemsStore } from "@/store/work-items";
import { workerStatePill, type PillTone } from "@/lib/worker-status";
import { workerPaneHref } from "@/lib/worker-href";
import { formatCalendarDate } from "@/lib/format";
import { usePaneLocations } from "@/lib/pane-names";
import { cn } from "@/lib/utils";
import { MarkdownView } from "@/components/MarkdownView";
import type { NoteLinkContext } from "./note-links";
import { PlanStepRow } from "./PlanStepRow";
import { WorkRecordRow } from "./WorkRecordRow";

const BAR: Record<PillTone, string> = {
  blue: "bg-phase-working", amber: "bg-amber", green: "bg-phase-done",
  red: "bg-destructive", neutral: "bg-faint", cyan: "bg-faint", violet: "bg-faint"
};

interface Props {
  workerId: string;
  projectSlug: string;
  workerSlug: string;
  gitRemote: string | null;
  /** Canvas id → title, for report links in notes. */
  canvasTitles: Map<string, string>;
}

interface EarlierHistoryState {
  workerId: string;
  rounds: PlanRoundDto[];
  hasMore: boolean;
  nextBefore: string | null;
  loaded: boolean;
  loadingMore: boolean;
  error: string | null;
  moreError: string | null;
}

async function fetchPlanHistoryDepth(
  workerId: string,
  getTarget: () => number,
  isCurrent: () => boolean
): Promise<{ rounds: PlanRoundDto[]; hasMore: boolean; nextBefore: string | null } | null> {
  const rounds: PlanRoundDto[] = [];
  const seen = new Set<string>();
  let before: string | null = null;
  let hasMore = true;
  let nextBefore: string | null = null;

  while (hasMore && rounds.length < getTarget()) {
    const remaining = getTarget() - rounds.length;
    const limit = Math.min(PLAN_HISTORY_MAX_LIMIT, Math.max(1, remaining));
    const page = await fetchPlanHistory(workerId, { before, limit });
    if (!isCurrent()) return null;
    let added = 0;
    for (const round of page.rounds) {
      if (seen.has(round.changedAt)) continue;
      seen.add(round.changedAt);
      rounds.push(round);
      added += 1;
    }
    hasMore = page.hasMore;
    nextBefore = page.nextBefore;
    if (!hasMore || !nextBefore || added === 0) break;
    before = nextBefore;
  }

  return { rounds, hasMore, nextBefore };
}

/** The worker's plan, as its worker keeps it: the state and the conclusion
 *  first, then progress, the goal, the open questions, and the steps of the
 *  current work, with older done steps folded into a count until asked for.
 *  The earlier goals' finished steps fold into one row, paged newest first. */
export function WorkerPlanCard({ workerId, projectSlug, workerSlug, gitRemote, canvasTitles }: Props) {
  const plan = useWorkerPlan(workerId);
  const running = useWorkerWakeActive(workerId);
  const failedAt = useWorkItemsStore((s) => {
    for (const it of s.items.values()) if (it.workerId === workerId) return it.failedAt ?? null;
    return null;
  });
  const failedKind = useWorkItemsStore((s) => {
    for (const it of s.items.values()) if (it.workerId === workerId) return it.failedKind ?? null;
    return null;
  });
  const panes = usePaneLocations();
  const [expanded, setExpanded] = useState(false);
  const [earlierOpen, setEarlierOpen] = useState(false);
  // The page's plan counts earlier work (earlierWork); its rounds are loaded
  // in pages while earlier work is open, refreshing only when earlierWork
  // itself changes rather than on every current-step update.
  const [history, setHistory] = useState<EarlierHistoryState | null>(null);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const historyGenRef = useRef(0);
  const loadedDepthRef = useRef<{ workerId: string; count: number; goals: number }>({
    workerId: "",
    count: 0,
    goals: 0
  });
  const activeRefreshRef = useRef<{ gen: number; target: number } | null>(null);
  const pendingLoadMoreRef = useRef<{ workerId: string; count: number }>({
    workerId: "",
    count: 0
  });
  const earlierGoalsCount = plan?.earlierWork?.goals ?? 0;
  const earlierKey = plan?.earlierWork
    ? `${plan.earlierWork.goals}:${plan.earlierWork.steps}:${plan.earlierWork.lastStepId}:${plan.earlierWork.updatedAt ?? ""}`
    : null;
  const readHistory = earlierOpen && earlierKey !== null;
  useEffect(() => {
    const gen = ++historyGenRef.current;
    activeRefreshRef.current = null;
    if (!readHistory) {
      loadedDepthRef.current = { workerId: "", count: 0, goals: 0 };
      pendingLoadMoreRef.current = { workerId: "", count: 0 };
      return;
    }
    const prevDepth = loadedDepthRef.current.workerId === workerId ? loadedDepthRef.current : null;
    if (pendingLoadMoreRef.current.workerId !== workerId) {
      pendingLoadMoreRef.current = { workerId: "", count: 0 };
    }
    const pendingMore = pendingLoadMoreRef.current.count;
    const deltaGoals = prevDepth ? Math.max(0, earlierGoalsCount - prevDepth.goals) : 0;
    const initialTarget = prevDepth && prevDepth.count > 0
      ? Math.max(PLAN_HISTORY_DEFAULT_LIMIT, prevDepth.count + deltaGoals + pendingMore)
      : PLAN_HISTORY_DEFAULT_LIMIT;
    const activeRefresh = { gen, target: initialTarget };
    activeRefreshRef.current = activeRefresh;
    let current = true;
    fetchPlanHistoryDepth(
      workerId,
      () => activeRefresh.target,
      () => current && gen === historyGenRef.current
    ).then(
      (page) => {
        if (!page || !current || gen !== historyGenRef.current) return;
        if (activeRefreshRef.current === activeRefresh) activeRefreshRef.current = null;
        pendingLoadMoreRef.current = { workerId: "", count: 0 };
        loadedDepthRef.current = { workerId, count: page.rounds.length, goals: earlierGoalsCount };
        setHistory({
          workerId,
          rounds: page.rounds,
          hasMore: page.hasMore,
          nextBefore: page.nextBefore,
          loaded: true,
          loadingMore: false,
          error: null,
          moreError: null
        });
      },
      (err: unknown) => {
        if (!current || gen !== historyGenRef.current) return;
        if (activeRefreshRef.current === activeRefresh) activeRefreshRef.current = null;
        pendingLoadMoreRef.current = { workerId: "", count: 0 };
        setHistory((prev) => {
          const same = prev?.workerId === workerId && prev.loaded;
          return {
            workerId,
            rounds: same ? prev.rounds : [],
            hasMore: same ? prev.hasMore : false,
            nextBefore: same ? prev.nextBefore : null,
            loaded: same,
            loadingMore: false,
            error: errorText(err),
            moreError: null
          };
        });
      }
    );
    return () => {
      current = false;
      if (activeRefreshRef.current === activeRefresh) activeRefreshRef.current = null;
    };
  }, [readHistory, workerId, earlierKey, earlierGoalsCount, historyAttempt]);

  const loadMoreEarlier = useCallback(() => {
    if (!history || history.workerId !== workerId || !history.hasMore || !history.nextBefore || history.loadingMore) {
      return;
    }
    const gen = historyGenRef.current;
    const prevPending = pendingLoadMoreRef.current.workerId === workerId ? pendingLoadMoreRef.current.count : 0;
    pendingLoadMoreRef.current = { workerId, count: prevPending + PLAN_HISTORY_DEFAULT_LIMIT };
    // If a history refresh is already in flight, extend its target depth rather
    // than firing a racing page request that the refresh could overwrite.
    if (activeRefreshRef.current && activeRefreshRef.current.gen === gen) {
      activeRefreshRef.current.target += PLAN_HISTORY_DEFAULT_LIMIT;
      setHistory((prev) => (prev && prev.workerId === workerId ? { ...prev, loadingMore: true, moreError: null } : prev));
      return;
    }
    const before = history.nextBefore;
    setHistory((prev) => (prev && prev.workerId === workerId ? { ...prev, loadingMore: true, moreError: null } : prev));
    fetchPlanHistory(workerId, { before, limit: PLAN_HISTORY_DEFAULT_LIMIT }).then(
      (page) => {
        if (gen !== historyGenRef.current) return;
        pendingLoadMoreRef.current = { workerId: "", count: 0 };
        setHistory((prev) => {
          if (!prev || prev.workerId !== workerId) return prev;
          const seen = new Set(prev.rounds.map((r) => r.changedAt));
          const added = page.rounds.filter((r) => !seen.has(r.changedAt));
          const nextRounds = [...prev.rounds, ...added];
          loadedDepthRef.current = { workerId, count: nextRounds.length, goals: earlierGoalsCount };
          return {
            ...prev,
            rounds: nextRounds,
            hasMore: page.hasMore,
            nextBefore: page.nextBefore,
            loadingMore: false,
            moreError: null
          };
        });
      },
      (err: unknown) => {
        if (gen !== historyGenRef.current) return;
        pendingLoadMoreRef.current = { workerId: "", count: 0 };
        setHistory((prev) => (
          prev && prev.workerId === workerId
            ? { ...prev, loadingMore: false, moreError: errorText(err) }
            : prev
        ));
      }
    );
  }, [history, workerId, earlierGoalsCount]);
  // Until its own fetch answers, a worker with no pushed plan is not known
  // to have none. Keyed by worker, so another worker's answer never stands.
  const [fetched, setFetched] = useState<{ workerId: string; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The startup lists cap how many work items they bring, and pushes can be
  // missed while disconnected: the open worker fetches its own.
  useEffect(() => {
    let current = true;
    useWorkerPlansStore.getState().fetchOne(workerId).then(
      () => { if (current) setFetched({ workerId, error: null }); },
      (err: unknown) => { if (current) setFetched({ workerId, error: errorText(err) }); }
    );
    return () => { current = false; };
  }, [workerId, attempt]);
  useEffect(() => {
    void useWorkItemsStore.getState().fetchByWorker(workerId).catch(() => {});
  }, [workerId]);
  const answer = fetched?.workerId === workerId ? fetched : null;
  const maxStepId = Math.max(0, ...(plan?.steps ?? []).map((step) => step.id), plan?.earlierWork?.lastStepId ?? 0);
  const ctx = useMemo<NoteLinkContext>(() => ({
    // A pane a note names may belong to another worker: link to where it is.
    paneHref: (paneId) => {
      const at = panes.get(paneId);
      if (at) return workerPaneHref(at.sessionName, at.windowName, paneId);
      // No window of its own (an archived worker): nothing to link to.
      return projectSlug && workerSlug ? workerPaneHref(projectSlug, workerSlug, paneId) : null;
    },
    paneName: (paneId) => panes.get(paneId)?.name ?? undefined,
    canvasTitle: (id) => canvasTitles.get(id),
    webBase: remoteWebBase(gitRemote),
    maxStepId
  }), [projectSlug, workerSlug, panes, canvasTitles, gitRemote, maxStepId]);

  const pill = workerStatePill(plan, failedAt, failedKind, running);
  const { done, total } = planProgress(plan);
  // The conclusion is the headline; a worker with nothing written yet says
  // so; a plan with a goal or steps but no conclusion has no headline.
  const nothingWritten = total === 0 && !plan?.goal && !plan?.openQuestions.length;
  const headline = plan?.conclusion?.trim() || (nothingWritten ? "No plan yet — the worker writes one when it starts." : null);
  const { current, earlier: localEarlier } = planRounds(plan ?? { steps: [] });
  const counted = plan?.earlierWork ?? null;
  const earlierGoals = counted ? counted.goals : localEarlier.length;
  const earlierSteps = counted ? counted.steps : localEarlier.reduce((n, round) => n + round.steps.length, 0);
  const historyHere = history?.workerId === workerId ? history : null;
  const earlier = counted
    ? (historyHere?.loaded ? historyHere.rounds : null)
    : [...localEarlier].reverse();
  const folded = foldSteps(current);
  const steps = expanded ? current : folded.shown;

  if (!plan && (!answer || answer.error !== null)) {
    return (
      <Section title="Plan" aria-label="Plan">
        <div data-slot="plan-card" className="p-4">
          {answer?.error != null
            ? (
              <InlineError detail={answer.error} onRetry={() => { setFetched(null); setAttempt((n) => n + 1); }}>
                Couldn't load the plan.
              </InlineError>
            )
            : <LoadingLine />}
        </div>
      </Section>
    );
  }

  return (
    <Section title="Plan" aria-label="Plan" trailing={<span data-slot="worker-state" className={cn("pill", `pill-${pill.tone}`)}>{pill.label}</span>}>
      <div data-slot="plan-card" className="flex flex-col gap-3.5 p-4">
        {headline && (
          <p data-slot="plan-conclusion" className="m-0 text-base font-semibold text-balance">{headline}</p>
        )}
        {total > 0 && (
          <div className="flex items-center gap-2.5">
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-sel">
              {/* It grows to the steps done (and turns colour) gently. */}
              <span data-slot="plan-progress-fill" className={cn("block h-1.5 rounded-full transition-[width,background-color] duration-300 ease-(--ease-ui) motion-reduce:transition-none", BAR[pill.tone])} style={{ width: `${Math.round((done / total) * 100)}%` }} />
            </span>
            <span data-slot="plan-progress" className="num shrink-0 text-xs text-muted-foreground">{done} of {total} done</span>
          </div>
        )}
        {plan?.goal && (
          <div className="flex flex-col gap-0.5">
            <span className="text-2xs font-semibold text-chrome">Goal</span>
            <p data-slot="plan-goal" className="m-0 text-sm text-muted-foreground">{plan.goal}</p>
          </div>
        )}
        {plan && plan.openQuestions.length > 0 && (
          <div data-slot="plan-questions" className="flex flex-col gap-1.5 rounded-md bg-amber/10 px-3 py-2.5">
            <span className="text-2xs font-semibold text-amber">Open questions</span>
            {plan.openQuestions.map((question) => (
              // Drawn as the chat draws it: a canvas link is a link.
              <div key={question} className="flex gap-2 text-sm">
                <CircleHelp className="mt-0.5 size-4 shrink-0 text-amber" aria-hidden />
                <MarkdownView text={question} dense />
              </div>
            ))}
          </div>
        )}
        {(total > 0 || earlierGoals > 0) && (
          <ul className="-mx-2 m-0 flex flex-col p-0">
            {earlierGoals > 0 && (
              <li className="list-none">
                <button type="button" data-slot="plan-earlier-work" aria-expanded={earlierOpen} onClick={() => {
                  if (earlierOpen) {
                    loadedDepthRef.current = { workerId: "", count: 0, goals: 0 };
                    pendingLoadMoreRef.current = { workerId: "", count: 0 };
                    activeRefreshRef.current = null;
                    setHistory(null);
                  }
                  setEarlierOpen(!earlierOpen);
                }}
                  className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-left text-xs text-chrome transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-11">
                  <ChevronRight aria-hidden className={cn("size-3 shrink-0 transition-transform", earlierOpen && "rotate-90")} />
                  {earlierOpen
                    ? "Hide earlier work"
                    : `Earlier work · ${earlierGoals} goal${earlierGoals === 1 ? "" : "s"}, ${earlierSteps} step${earlierSteps === 1 ? "" : "s"}`}
                </button>
                <Fold open={earlierOpen}>
                {historyHere?.error != null && (
                  <div data-slot="plan-earlier-error" className="px-2 pb-2">
                    <InlineError detail={historyHere.error} onRetry={() => setHistoryAttempt((n) => n + 1)}>Couldn't load earlier work.</InlineError>
                  </div>
                )}
                {!earlier && historyHere?.error == null && <div className="px-2 pb-2"><LoadingLine /></div>}
                {earlier && (
                  <ul className="m-0 flex flex-col gap-2 p-0 pb-2">
                    {earlier.map((round) => (
                      <li key={round.changedAt} data-slot="plan-earlier-round" className="list-none">
                        <div className="flex items-baseline gap-2 px-2 pt-1.5">
                          <span data-slot="plan-round-goal" title={round.goal} className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{round.goal}</span>
                          <span data-slot="plan-round-meta" className="num shrink-0 text-2xs text-faint">
                            {round.steps.length} step{round.steps.length === 1 ? "" : "s"} · {formatCalendarDate(round.changedAt)}
                          </span>
                        </div>
                        <ul className="m-0 flex flex-col p-0">
                          {round.steps.map((step) => <PlanStepRow key={step.id} step={step} ctx={ctx} />)}
                        </ul>
                      </li>
                    ))}
                  </ul>
                )}
                {counted && historyHere?.moreError != null && (
                  <div data-slot="plan-earlier-more-error" className="px-2 pb-2">
                    <InlineError detail={historyHere.moreError} onRetry={loadMoreEarlier}>Couldn't load earlier work.</InlineError>
                  </div>
                )}
                {counted && historyHere?.loaded && historyHere.hasMore && historyHere.moreError == null && (
                  <div className="px-2 pb-2">
                    <button
                      type="button"
                      data-slot="plan-earlier-load-more"
                      disabled={historyHere.loadingMore}
                      onClick={loadMoreEarlier}
                      className="inline-flex items-center rounded-sm px-2 py-1 text-xs text-chrome transition-colors hover:bg-sel hover:text-foreground disabled:opacity-50 pointer-coarse:min-h-11"
                    >
                      {historyHere.loadingMore ? "Loading…" : "Show older"}
                    </button>
                  </div>
                )}
                </Fold>
              </li>
            )}
            {/* A toggle, written like the panel's "› Archived": "2 steps done
                earlier" read as a note, and once open nothing folded the
                steps again. */}
            {folded.earlierDone > 0 && (
              <li className="list-none">
                <button type="button" data-slot="plan-earlier" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
                  className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-left text-xs text-chrome transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-11">
                  <ChevronRight aria-hidden className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")} />
                  {expanded ? "Hide earlier steps" : `Show ${folded.earlierDone} earlier step${folded.earlierDone === 1 ? "" : "s"}`}
                </button>
              </li>
            )}
            {steps.map((step) => <PlanStepRow key={step.id} step={step} ctx={ctx} />)}
          </ul>
        )}
        {/* The worker's history, beside its current plan. */}
        <WorkRecordRow workerId={workerId} />
      </div>
    </Section>
  );
}
