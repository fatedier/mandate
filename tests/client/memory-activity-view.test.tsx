import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { MemoryDreamRunDto, MemoryEntryDto, MemoryStatsResponse, SkillReviewRunDto, SkillTidyRunDto } from "@shared/api-contracts";
import { ActivityView } from "@/routes/memory/dream/ActivityView";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { memoryEntry } from "../helpers/client-builders.js";

/**
 * The activity feed on the list language: selection is a --sel fill, a kind is
 * not a colour, and a dream's partitions sit in a panel row rather than a
 * left-bordered card.
 *
 * happy-dom performs no layout, so nothing here reads a box: the assertions are
 * class tokens on the selected chip and the absence of the old vocabulary in
 * the rendered markup.
 */

let seq = 0;

function run(
  startedAt: string,
  finishedAt: string | null,
  over: Partial<MemoryDreamRunDto> = {}
): MemoryDreamRunDto {
  return {
    id: `drm_${++seq}`,
    trigger: "idle",
    status: "succeeded",
    provider: "codex",
    model: "m",
    phase: "user",
    projectId: null,
    projectName: null,
    appliedCount: 1,
    actionCount: 3,
    actionCounts: { update: 1, merge: 0, archive: 0, move: 0, split: 0 },
    rejectedCount: 0,
    finishReason: null,
    error: null,
    metadata: null,
    startedAt,
    finishedAt,
    availableCountBefore: 0,
    availableCountAfter: null,
    ...over
  };
}

/** What the one learned entry is; a test may make it project-scoped. */
let learned: Partial<MemoryEntryDto> = {};
/** What the one dream run did; a test may change its counts. */
let dreamRun: Partial<MemoryDreamRunDto> = {};
/** The archived entries; a test may add a forgotten one. */
let archivedEntries: MemoryEntryDto[] = [];
/** What an extraction rewrote last; a test may add one. */
let updatedEntries: MemoryEntryDto[] = [];
/** The requested skill reviews; a test may add some, or make the read fail. */
let reviewRuns: SkillReviewRunDto[] = [];
/** The tidies of all skills, read with the reviews. */
let tidyRuns: SkillTidyRunDto[] = [];
let reviewsFail = false;
/** The memories and dreams: a test may make them empty, or their read fail. */
let feedEmpty = false;
let feedFail = false;

/** One learned entry, nothing archived, one finished dream of one run. */
function bodyFor(url: string): unknown {
  if (!url.includes("/api/skills/reviews")) {
    if (feedFail) throw new Error("feed unavailable");
    if (feedEmpty) return url.includes("/dream/runs") ? { runs: [] } : { entries: [] };
  }
  if (url.includes("/api/skills/reviews")) {
    if (reviewsFail) throw new Error("reviews unavailable");
    return { runs: reviewRuns, tidies: tidyRuns };
  }
  if (url.includes("/dream/runs")) {
    return { runs: [run("2026-07-28T08:00:00.000Z", "2026-07-28T08:02:00.000Z", dreamRun)] };
  }
  if (url.includes("status=archived")) {
    return { entries: archivedEntries };
  }
  if (url.includes("updated=1")) {
    return { entries: updatedEntries };
  }
  // The parts a dream split off are left out before the limit, by the server.
  if (url.includes("status=all&learned=1")) return { entries: [memoryEntry(learned)] };
  // No silent `{ ok: true }`: a request this stub does not know is a request
  // the view makes that the test never modelled.
  throw new Error("unmocked fetch: " + url);
}

afterEach(() => {
  // Unmount and put fetch back before the fixture its stub reads is reset.
  runCleanups();
  learned = {};
  dreamRun = {};
  archivedEntries = [];
  updatedEntries = [];
  reviewRuns = [];
  tidyRuns = [];
  reviewsFail = false;
  feedEmpty = false;
  feedFail = false;
});

async function render(stats: MemoryStatsResponse | null = null): Promise<HTMLElement> {
  mockFetch(({ url }) => {
    try {
      return new Response(JSON.stringify(bodyFor(url)));
    } catch (error) {
      if (url.includes("/api/skills/reviews") || feedFail) return new Response("busy", { status: 503 });
      throw error;
    }
  });
  const { host } = await mountAsync(
    <MemoryRouter>
      <ActivityView stats={stats} />
    </MemoryRouter>
  );
  // The view loads on a zero timer; let it fire and the responses land.
  await settle(10);
  return host;
}

function review(over: Partial<SkillReviewRunDto>): SkillReviewRunDto {
  return {
    id: `skr_${++seq}`, threadId: "thr_w", threadTitle: "cert renewal", threadKind: "worker", status: "succeeded", outcome: "none",
    skillId: null, skillName: null, revision: null, reason: null, error: null,
    createdAt: "2026-07-28T09:00:00.000Z", startedAt: "2026-07-28T09:00:01.000Z", finishedAt: "2026-07-28T09:02:00.000Z",
    ...over
  };
}

test("when the reviews cannot be read, the rest of the feed still shows and says so", async () => {
  reviewsFail = true;
  const el = await render();
  expect(el.textContent).toContain("Learned");
  expect(el.textContent).toContain("Dream");
  expect(el.textContent).toContain("Couldn't load skill reviews.");
  expect(el.querySelectorAll('[data-slot="review-event"]').length).toBe(0);
});

test("a reviews read that succeeds on Retry clears its error, even while the feed fails", async () => {
  reviewsFail = true;
  reviewRuns = [review({ outcome: "none", reason: "A one-off." })];
  const el = await render();
  expect(el.textContent).toContain("Couldn't load skill reviews.");
  reviewsFail = false;
  feedFail = true;
  const retry = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!;
  await act(async () => { retry.click(); });
  await settle(20);
  expect(el.textContent?.includes("Couldn't load skill reviews.")).toBe(false);
  expect(el.querySelectorAll('[data-slot="review-event"]').length).toBe(1);
  expect(el.textContent).toContain("Couldn't refresh activity.");
});

test("Skills filter isolates review and tidy events, and empty filtered views offer Show everything", async () => {
  reviewRuns = [review({ outcome: "created", skillId: "skl_1", skillName: "deploy-check", revision: 1, reason: "Captured deploy order." })];
  tidyRuns = [{
    id: "skt_1", status: "succeeded", reason: "Pruned stale rule.", error: null,
    changed: [{ skillId: "skl_1", skillName: "deploy-check", revision: 2 }],
    createdAt: "2026-07-28T09:10:00.000Z", startedAt: "2026-07-28T09:10:01.000Z", finishedAt: "2026-07-28T09:11:00.000Z"
  }];
  const el = await render();

  const chip = (label: string) =>
    [...el.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((b) => b.textContent === label)!;

  await act(async () => { chip("Skills").click(); });
  await settle(10);
  expect(el.querySelectorAll('[data-slot="review-event"]').length).toBe(1);
  expect(el.querySelectorAll('[data-slot="tidy-event"]').length).toBe(1);
  expect(el.querySelectorAll('[data-slot="memory-preview"]').length).toBe(0);

  // Forgotten has 0 items -> filter-specific empty copy + Show everything reset button.
  await act(async () => { chip("Forgotten").click(); });
  await settle(10);
  expect(el.textContent).toContain("No forgotten events in recent activity.");
  const reset = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Show everything")!;
  expect(reset.classList.contains("hit")).toBe(true);
  expect(reset.classList.contains("relative")).toBe(true);
  await act(async () => { reset.click(); });
  await settle(10);
  expect(chip("Everything").getAttribute("aria-pressed")).toBe("true");
  expect(el.querySelectorAll('[data-slot="memory-preview"]').length).toBe(1);

  // Dreams filter uses singular noun in empty copy ("No dream events", not "No dreams events").
  feedEmpty = true;
  const elNoDreams = await render();
  const dreamChip = [...elNoDreams.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((b) => b.textContent === "Dreams")!;
  await act(async () => { dreamChip.click(); });
  await settle(10);
  expect(elNoDreams.textContent).toContain("No dream events in recent activity.");
});
