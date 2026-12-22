import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { WorkerPlanCard } from "@/routes/window/plan/WorkerPlanCard";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { emptyPlan, type WorkerPlanDto, type PlanStepDto } from "@shared/api/plans";
import { planForPage, planHistoryPage } from "@shared/plan-rounds";
import { useSnapshotStore } from "@/store/snapshot";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settle } from "../helpers/mount.js";

const fetched: string[] = [];

beforeEach(() => {
  // The card fetches its own plan and work item; answer both with "not found"
  // so what a test seeded in the stores is what the card shows.
  mockFetch(({ url }) => {
    fetched.push(url);
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  });
});

afterEach(() => {
  // Unmount before the stores the card reads are reset under it.
  runCleanups();
  useWorkerPlansStore.setState({ plans: new Map() });
  useSnapshotStore.setState({ snapshot: null });
  fetched.length = 0;
});

function render(ui: React.ReactNode) {
  mount(<MemoryRouter>{ui}</MemoryRouter>);
}

const q = (selector: string, from: ParentNode = document) => from.querySelector(selector)!;
const all = (selector: string) => [...document.querySelectorAll(selector)];
const click = (el: Element) => act(() => (el as HTMLElement).click());

// Timestamps the card shows as dates are noon UTC, so the day reads the same in
// every timezone the suite runs in.
const step = (id: number, status: PlanStepDto["status"], extra: Partial<PlanStepDto> = {}): PlanStepDto => ({
  id, title: `step ${id}`, status, note: null, createdAt: "2026-09-10T12:00:00.000Z", startedAt: null,
  blockedAt: null, completedAt: null, updatedAt: "2026-09-14T12:00:00.000Z", ...extra
});
const plan: WorkerPlanDto = {
  ...emptyPlan("wkr_1"),
  goal: "Release entries on a short TTL",
  conclusion: "Waiting on upstream project-2",
  openQuestions: ["Split the cache into its own PR?"],
  steps: [
    ...Array.from({ length: 7 }, (_, i) => step(i + 1, "done", { note: i === 6 ? "merged in c0ffee1, see %133" : "ok", completedAt: `2026-09-1${i}T12:00:00.000Z` })),
    step(8, "blocked", { note: "project-2#17", blockedAt: "2026-09-14T12:00:00.000Z" }),
    step(9, "pending")
  ],
  updatedAt: "2026-09-14T12:00:00.000Z"
};
const props = { workerId: "wkr_1", projectSlug: "project-1", workerSlug: "project-2", gitRemote: "git@github.com:acmecorp/project-1.git", canvasTitles: new Map<string, string>() };

// A worker that changed its goal started new work: the card shows that work,
// and the earlier goals' finished steps fold into one row, by goal.
const at = (h: number) => `2026-10-12T${String(h).padStart(2, "0")}:00:00.000Z`;
const reAimed: WorkerPlanDto = {
  ...emptyPlan("wkr_1"),
    goal: "Find why the image build fails",
    goalHistory: [
      { goal: "Draft the release notes", changedAt: at(10) },
      { goal: "Open the release PR", changedAt: at(12) }
    ],
    steps: [
      step(1, "done", { createdAt: at(8), completedAt: at(8) }),
      step(2, "done", { createdAt: at(9), completedAt: at(9) }),
      step(3, "pending", { createdAt: at(9) }),
      step(4, "done", { createdAt: at(10), completedAt: at(11) }),
      step(5, "done", { createdAt: at(12), completedAt: at(13) }),
      step(6, "in_progress", { createdAt: at(12), startedAt: at(13) })
    ],
    updatedAt: at(13)
};
const roundsShown = () => all('[data-slot="plan-earlier-round"]').map((round) => ({
  goal: q('[data-slot="plan-round-goal"]', round).textContent,
  title: q('[data-slot="plan-round-goal"]', round).getAttribute("title"),
  meta: q('[data-slot="plan-round-meta"]', round).textContent,
  steps: [...round.querySelectorAll('[data-slot="plan-step"]')].map((el) => el.getAttribute("data-step-id"))
}));
const ROUNDS = [
  { goal: "Open the release PR", title: "Open the release PR", meta: "1 step · Oct 12", steps: ["4"] },
  { goal: "Draft the release notes", title: "Draft the release notes", meta: "2 steps · Oct 12", steps: ["1", "2"] }
];

test("a plan re-aimed shows its current work, and earlier work folds by the goal it served", () => {
  setSystemTime(new Date("2026-10-14T12:00:00"));
  onCleanup(() => setSystemTime());
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", reAimed]]) });
  render(<WorkerPlanCard {...props} />);
  expect(q('[data-slot="plan-progress"]').textContent).toBe("1 of 3 done");
  const listed = () => all('[data-slot="plan-step"]').map((el) => el.getAttribute("data-step-id"));
  // A step still open from before stays in the current work.
  expect(listed()).toEqual(["3", "5", "6"]);
  const toggle = () => q('[data-slot="plan-earlier-work"]');
  expect(toggle().textContent).toBe("Earlier work · 2 goals, 3 steps");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector('[data-slot="plan-earlier-round"]') === null).toBe(true);
  click(toggle());
  expect(toggle().textContent).toBe("Hide earlier work");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(roundsShown()).toEqual(ROUNDS);
  expect(listed()).toEqual(["4", "1", "2", "3", "5", "6"]);
  click(toggle());
  expect(listed()).toEqual(["3", "5", "6"]);
});

// The page receives the current work and earlier work counted; opening earlier
// work reads paginated history newest-first, ignores current-step updates, and
// refreshes when a new earlier goal arrives.
test("from the page's plan, earlier work pages history and refreshes only when earlierWork changes", async () => {
  setSystemTime(new Date("2026-10-14T12:00:00"));
  onCleanup(() => setSystemTime());
  let whole: WorkerPlanDto = reAimed;
  let failNext = false;
  const historyReads: string[] = [];
  mockFetch(({ url }) => {
    if (url.includes("/api/workers/wkr_1/plan/history")) {
      historyReads.push(url);
      if (failNext) { failNext = false; return new Response(JSON.stringify({ error: "database is locked" }), { status: 500 }); }
      const parsed = new URL(url, "http://localhost");
      const before = parsed.searchParams.get("before");
      const limit = Number(parsed.searchParams.get("limit") ?? "10");
      return jsonResponse(planHistoryPage(whole, { before, limit }));
    }
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  });
  // Just re-aimed, nothing written for the new goal yet: the current work is
  // the step still open from before, and its note names a later step.
  const sent = planForPage({ ...reAimed, steps: reAimed.steps.filter((s) => s.id <= 4).map((s) => s.id === 3 ? { ...s, note: "compare with #4, see #9" } : s) });
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", sent]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  const toggle = () => q('[data-slot="plan-earlier-work"]');
  expect(toggle().textContent).toBe("Earlier work · 2 goals, 3 steps");
  expect(historyReads).toStrictEqual([]);
  expect(all('[data-slot="plan-step"]').map((el) => el.getAttribute("data-step-id"))).toEqual(["3"]);
  // #4 is an earlier step, past every id the page has: still a step, not an issue.
  click(q('[data-slot="plan-step"][data-step-id="3"] button'));
  expect(document.querySelector('[data-slot="plan-step"][data-step-id="3"] a[href$="/issues/4"]') === null).toBe(true);
  expect(document.querySelector('[data-slot="plan-step"][data-step-id="3"] a[href$="/issues/9"]')).not.toBeNull();
  failNext = true;
  click(toggle());
  await settle();
  expect(q('[data-slot="plan-earlier-error"]').textContent).toContain("Couldn't load earlier work.");
  click(q('[data-slot="plan-earlier-error"] button'));
  await settle();
  expect(roundsShown()).toEqual(ROUNDS);
  expect(historyReads).toHaveLength(2);
  // Current-step update while earlier work is open: updatedAt moves on,
  // earlierWork is unchanged, so history is NOT re-fetched.
  const stepMoved: WorkerPlanDto = { ...reAimed, updatedAt: at(14), steps: reAimed.steps.map((s) => s.id === 6 ? { ...s, status: "done" as const, completedAt: at(14) } : s) };
  await act(async () => { useWorkerPlansStore.getState().upsert(planForPage(stepMoved)); });
  await settle();
  expect(historyReads).toHaveLength(2);
  // A new goal changes earlierWork: earlier work refreshes with the newest round first.
  whole = { ...reAimed, goalHistory: [...reAimed.goalHistory, { goal: "Find why the image build fails", changedAt: at(15) }], goal: "Write it up", updatedAt: at(15),
    steps: reAimed.steps.map((s) => ({ ...s, status: "done" as const, completedAt: s.completedAt ?? at(14) })) };
  await act(async () => { useWorkerPlansStore.getState().upsert(planForPage(whole)); });
  await settle();
  expect(historyReads).toHaveLength(3);
  expect(roundsShown().map((r) => r.steps)).toEqual([["5", "6"], ["4"], ["1", "2", "3"]]);
  expect(toggle().textContent).toBe("Hide earlier work");
});

test("earlier work loads older pages via Show older, recovers from page-2 errors, and preserves loaded pages when a new goal arrives", async () => {
  const goalCount = 12;
  const iso = (i: number) => `2026-10-${String(i).padStart(2, "0")}T12:00:00.000Z`;
  let whole: WorkerPlanDto = {
    ...emptyPlan("wkr_1"),
    goal: "Current goal",
    goalHistory: Array.from({ length: goalCount }, (_, i) => ({
      goal: `Goal ${i + 1}`,
      changedAt: iso(i + 2)
    })),
    steps: [
      ...Array.from({ length: goalCount }, (_, i) =>
        step(i + 1, "done", { createdAt: iso(i + 1), completedAt: iso(i + 1) })
      ),
      step(goalCount + 1, "in_progress", { createdAt: iso(goalCount + 2), startedAt: iso(goalCount + 2) })
    ],
    updatedAt: iso(goalCount + 2)
  };
  let failLoadMore = false;
  const calls: string[] = [];
  mockFetch(({ url }) => {
    if (url.includes("/api/workers/wkr_1/plan/history")) {
      calls.push(url);
      const parsed = new URL(url, "http://localhost");
      const before = parsed.searchParams.get("before");
      if (before && failLoadMore) {
        failLoadMore = false;
        return new Response(JSON.stringify({ error: "temporary timeout" }), { status: 503 });
      }
      const limit = Number(parsed.searchParams.get("limit") ?? "10");
      return jsonResponse(planHistoryPage(whole, { before, limit }));
    }
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  });

  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", planForPage(whole)]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  click(q('[data-slot="plan-earlier-work"]'));
  await settle();

  // First page loads newest 10 goals (Goal 12 down to Goal 3) and offers Show older.
  expect(roundsShown().map((r) => r.goal)).toEqual([
    "Goal 12", "Goal 11", "Goal 10", "Goal 9", "Goal 8", "Goal 7", "Goal 6", "Goal 5", "Goal 4", "Goal 3"
  ]);
  expect(q('[data-slot="plan-earlier-load-more"]').textContent).toBe("Show older");

  // Failed Show older keeps page 1 visible and allows Retry.
  failLoadMore = true;
  click(q('[data-slot="plan-earlier-load-more"]'));
  await settle();
  expect(roundsShown()).toHaveLength(10);
  expect(q('[data-slot="plan-earlier-more-error"]').textContent).toContain("Couldn't load earlier work.");

  click(q('[data-slot="plan-earlier-more-error"] button'));
  await settle();
  expect(roundsShown().map((r) => r.goal)).toEqual([
    "Goal 12", "Goal 11", "Goal 10", "Goal 9", "Goal 8", "Goal 7", "Goal 6", "Goal 5", "Goal 4", "Goal 3", "Goal 2", "Goal 1"
  ]);
  expect(document.querySelector('[data-slot="plan-earlier-load-more"]') === null).toBe(true);

  // A new goal finishes while all 12 rounds are expanded: Goal 13 is prepended without losing Goal 2 & Goal 1.
  whole = {
    ...whole,
    goal: "Next goal",
    goalHistory: [...whole.goalHistory, { goal: "Current goal", changedAt: iso(goalCount + 3) }],
    steps: [
      ...whole.steps.map((s) => s.id === goalCount + 1 ? { ...s, status: "done" as const, completedAt: iso(goalCount + 2) } : s),
      step(goalCount + 2, "in_progress", { createdAt: iso(goalCount + 3), startedAt: iso(goalCount + 3) })
    ],
    updatedAt: iso(goalCount + 3)
  };
  await act(async () => { useWorkerPlansStore.getState().upsert(planForPage(whole)); });
  await settle();
  expect(roundsShown().map((r) => r.goal)).toEqual([
    "Current goal", "Goal 12", "Goal 11", "Goal 10", "Goal 9", "Goal 8", "Goal 7", "Goal 6", "Goal 5", "Goal 4", "Goal 3", "Goal 2", "Goal 1"
  ]);

  // Reopening the oldest loaded goal's only completed step removes Goal 1 from history (no duplicate across history and current work).
  whole = {
    ...whole,
    steps: whole.steps.map((s) => s.id === 1 ? { ...s, status: "pending" as const, completedAt: null, updatedAt: iso(goalCount + 4) } : s),
    updatedAt: iso(goalCount + 4)
  };
  await act(async () => { useWorkerPlansStore.getState().upsert(planForPage(whole)); });
  await settle();
  expect(roundsShown().map((r) => r.goal)).toEqual([
    "Current goal", "Goal 12", "Goal 11", "Goal 10", "Goal 9", "Goal 8", "Goal 7", "Goal 6", "Goal 5", "Goal 4", "Goal 3", "Goal 2"
  ]);
  expect(all('[data-slot="plan-step"][data-step-id="1"]')).toHaveLength(1);

  // Editing an earlier completed step's title updates earlierWork.updatedAt and refreshes the open history.
  whole = {
    ...whole,
    steps: whole.steps.map((s) => s.id === 12 ? { ...s, title: "Updated step 12 title", updatedAt: iso(goalCount + 5) } : s),
    updatedAt: iso(goalCount + 5)
  };
  await act(async () => { useWorkerPlansStore.getState().upsert(planForPage(whole)); });
  await settle();
  expect(q('[data-slot="plan-step"][data-step-id="12"]').textContent).toContain("Updated step 12 title");
});

test("clicking Show older while a history refresh is in flight preserves all requested pages without racing", async () => {
  const goalCount = 20;
  const iso = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 3_600_000).toISOString();
  let whole: WorkerPlanDto = {
    ...emptyPlan("wkr_1"),
    goal: "Current goal",
    goalHistory: Array.from({ length: goalCount }, (_, i) => ({
      goal: `Goal ${i + 1}`,
      changedAt: iso(i + 2)
    })),
    steps: [
      ...Array.from({ length: goalCount }, (_, i) =>
        step(i + 1, "done", { createdAt: iso(i + 1), completedAt: iso(i + 1), updatedAt: iso(i + 1) })
      ),
      step(goalCount + 1, "in_progress", { createdAt: iso(goalCount + 2), startedAt: iso(goalCount + 2) })
    ],
    updatedAt: iso(goalCount + 2)
  };
  let holdNext = false;
  let releaseHeld: (() => void) | null = null;
  const historyUrls: string[] = [];
  mockFetch(({ url }) => {
    if (url.includes("/api/workers/wkr_1/plan/history")) {
      historyUrls.push(url);
      const parsed = new URL(url, "http://localhost");
      const before = parsed.searchParams.get("before");
      const limit = Number(parsed.searchParams.get("limit") ?? "10");
      const response = () => jsonResponse(planHistoryPage(whole, { before, limit }));
      if (holdNext) {
        holdNext = false;
        return new Promise<Response>((resolve) => {
          releaseHeld = () => resolve(response());
        });
      }
      return response();
    }
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  });

  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", planForPage(whole)]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  click(q('[data-slot="plan-earlier-work"]'));
  await settle();
  expect(roundsShown()).toHaveLength(10);
  expect(historyUrls).toHaveLength(1);

  // Trigger a refresh and hold its first request in flight.
  holdNext = true;
  whole = {
    ...whole,
    steps: whole.steps.map((s) => s.id === 20 ? { ...s, title: "Edited step 20", updatedAt: iso(goalCount + 5) } : s),
    updatedAt: iso(goalCount + 5)
  };
  await act(async () => { useWorkerPlansStore.getState().upsert(planForPage(whole)); });
  expect(historyUrls).toHaveLength(2);

  // Click Show older while the refresh is still pending: extends the refresh rather than launching a competing fetch.
  click(q('[data-slot="plan-earlier-load-more"]'));
  expect(q('[data-slot="plan-earlier-load-more"]').textContent).toBe("Loading…");
  expect(historyUrls).toHaveLength(2);

  // Release the held refresh page 1; the refresh loop fetches page 2 and commits all 20 refreshed goals.
  await act(async () => { releaseHeld!(); });
  await settle();
  expect(historyUrls).toHaveLength(3);
  expect(roundsShown()).toHaveLength(20);
  expect(roundsShown()[0]!.goal).toBe("Goal 20");
  expect(roundsShown()[19]!.goal).toBe("Goal 1");
  expect(q('[data-slot="plan-step"][data-step-id="20"]').textContent).toContain("Edited step 20");
  expect(document.querySelector('[data-slot="plan-earlier-load-more"]') === null).toBe(true);
});

test("a failed plan fetch is the inline error, not \"No plan yet\"; Retry fetches again", async () => {
  let planCalls = 0;
  mockFetch(({ url }) => {
    if (!url.includes("/plan")) return jsonResponse({ error: "not in this test" }, 404);
    planCalls += 1;
    return planCalls === 1 ? jsonResponse({ error: "database is locked" }, 500) : jsonResponse({ plan: emptyPlan("wkr_2") });
  });
  render(<WorkerPlanCard {...props} workerId="wkr_2" />);
  await settle();
  const failed = q('[data-slot="plan-card"] [data-slot="inline-error"]');
  expect(failed.textContent).toContain("Couldn't load the plan.");
  expect(failed.querySelector("p")!.textContent).toBe("database is locked");
  expect(document.body.textContent).not.toContain("No plan yet");
  expect(document.querySelector('[data-slot="worker-state"]') === null).toBe(true);
  await click([...failed.querySelectorAll("button")].find((b) => b.textContent === "Retry")!);
  await settle();
  expect(planCalls).toBe(2);
  expect(document.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(q('[data-slot="plan-conclusion"]').textContent).toBe("No plan yet — the worker writes one when it starts.");
});

test("a plan already pushed shows even when the fetch fails", async () => {
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", plan]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  expect(q('[data-slot="plan-conclusion"]').textContent).toBe("Waiting on upstream project-2");
  expect(document.querySelector('[data-slot="inline-error"]') === null).toBe(true);
});

test("a pane in another worker links to that worker's pane route", () => {
  useSnapshotStore.setState({ snapshot: { sessions: [{ sessionName: "other-project", windows: [{ windowName: "other-worker", panes: [
    { paneId: "%77", sessionName: "other-project", windowName: "other-worker", metadata: { name: "Other pane", description: "", updatedAt: "" } }
  ] }] }] } });
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", { ...plan, steps: [step(1, "in_progress", { note: "running in %77" })] }]]) });
  render(<WorkerPlanCard {...props} />);
  const link = q('a[href="/projects/other-project/workers/other-worker/pane/%2577"]');
  expect(link.textContent).toBe("Other pane");
});

// ---- The worker's task record, on its Plan tab ----

const RECORD = { id: "mem_rec1", content: "Export rows to CSV\n\n- **Done:** every step, shipped", updatedAt: "2026-10-14T09:00:00.000Z" };

function answerRecord(answers: Array<() => Response>) {
  const reads: string[] = [];
  mockFetch(({ url }) => {
    if (url.endsWith("/api/workers/wkr_1/record")) {
      reads.push(url);
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    }
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  });
  return reads;
}

test("opening it shows the whole record as Markdown and fetches it again", async () => {
  setSystemTime(new Date("2026-10-14T12:30:00.000Z"));
  onCleanup(() => setSystemTime());
  const reads = answerRecord([() => jsonResponse({ record: RECORD })]);
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", plan]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  expect(reads).toHaveLength(1);
  click(q('[data-slot="plan-work-record"]'));
  await settle();
  expect(q('[data-slot="plan-work-record"]').getAttribute("aria-expanded")).toBe("true");
  expect(q('[data-slot="plan-work-record-body"] strong').textContent).toBe("Done:");
  expect(q('[data-slot="plan-work-record-body"]').textContent).toContain("every step, shipped");
  expect(reads).toHaveLength(2);
});

// Extraction rewrites the record when the worker's window is compacted or
// archived: the row shows the rewrite while it is on screen.
test("the row reads its record again when it is rewritten, and after the event stream comes back", async () => {
  setSystemTime(new Date("2026-10-14T12:30:00.000Z"));
  onCleanup(() => setSystemTime());
  const rewritten = { ...RECORD, content: "Export rows to CSV and JSON\n\n- **Done:** both formats", updatedAt: "2026-10-14T12:00:00.000Z" };
  const reads = answerRecord([() => jsonResponse({ record: RECORD }), () => jsonResponse({ record: rewritten })]);
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", plan]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  expect(reads).toHaveLength(1);
  act(() => { window.dispatchEvent(new CustomEvent("mandate:worker-record-updated", { detail: { workerId: "wkr_2" } })); });
  await settle();
  expect(reads).toHaveLength(1);
  act(() => { window.dispatchEvent(new CustomEvent("mandate:worker-record-updated", { detail: { workerId: "wkr_1" } })); });
  await settle();
  expect(reads).toHaveLength(2);
  expect(q('[data-slot="plan-work-record"]').textContent).toBe("Work record · Updated 30m ago");
  expect(q('[data-slot="plan-work-record-first-line"]').textContent).toBe("Export rows to CSV and JSON");
  act(() => { window.dispatchEvent(new CustomEvent("mandate:sse-open")); });
  await settle();
  expect(reads).toHaveLength(3);
});

test("a failed fetch shows an inline error with retry", async () => {
  setSystemTime(new Date("2026-10-14T12:30:00.000Z"));
  onCleanup(() => setSystemTime());
  const reads = answerRecord([
    () => new Response(JSON.stringify({ error: "database is locked" }), { status: 500 }),
    () => jsonResponse({ record: RECORD })
  ]);
  useWorkerPlansStore.setState({ plans: new Map([["wkr_1", plan]]) });
  render(<WorkerPlanCard {...props} />);
  await settle();
  expect(q('[data-slot="plan-work-record-error"]').textContent).toContain("Couldn't load the work record.");
  click(q('[data-slot="plan-work-record-error"] button'));
  await settle();
  expect(reads).toHaveLength(2);
  expect(q('[data-slot="plan-work-record"]').textContent).toBe("Work record · Updated 3h ago");
  expect(document.querySelector('[data-slot="plan-work-record-error"]') === null).toBe(true);
});
