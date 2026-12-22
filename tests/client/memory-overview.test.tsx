import { describe, expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import type { MemoryDreamRunDto, MemoryStatsResponse } from "@shared/api-contracts";
import { OverviewView } from "@/routes/memory/OverviewView";
import type { DreamBatch } from "@/routes/memory/dream/memory-run-model";
import { mountAsync } from "../helpers/mount.js";
import { memoryEntry } from "../helpers/client-builders.js";

/**
 * The Overview in the app's list language: four titled sections, each one
 * header line over one quiet panel; and its name-collision notice. happy-dom
 * performs no layout, so nothing here reads a box — the assertions are section
 * titles, row text, hrefs, and the classes the design fixes.
 */

const STATS: MemoryStatsResponse = {
  totals: { available: 10, archived: 2, total: 12 },
  byScope: { user: 2, project: 8 },
  byType: { preference: 4, knowledge: 3 },
  byProject: [
    { projectId: "p1", name: "project-3", count: 7 },
    { projectId: "p2", name: "mandate", count: 3 }
  ],
  // Every band distinct, so a row reading the wrong one cannot pass by coincidence.
  projectNames: { p1: "project-3", p2: "mandate" }
};

let runSeq = 0;
function run(over: Partial<MemoryDreamRunDto> = {}): MemoryDreamRunDto {
  return {
    id: `drm-${++runSeq}`,
    trigger: "idle",
    status: "succeeded",
    provider: "codex",
    model: "codex/gpt-5.6-sol",
    phase: "user",
    projectId: null,
    projectName: null,
    appliedCount: 5,
    actionCount: 0,
    actionCounts: { update: 1, merge: 0, archive: 1, move: 0, split: 0 },
    rejectedCount: 0,
    finishReason: null,
    error: null,
    metadata: null,
    startedAt: "2026-07-27T07:00:00.000Z",
    finishedAt: "2026-07-27T07:02:00.000Z",
    availableCountBefore: 0,
    availableCountAfter: 0,
    ...over
  };
}

const LAST_DREAM: DreamBatch = {
  id: "drm-1",
  startedAt: "2026-07-27T07:00:00.000Z",
  finishedAt: "2026-07-27T07:02:00.000Z",
  running: false,
  runs: [run({ phase: "project", projectId: "p1", projectName: "project-3" }), run()]
};

const JUST_LEARNED = [
  memoryEntry({ content: "newest", createdAt: "2026-07-28T11:00:00.000Z" }),
  memoryEntry({ content: "older", createdAt: "2026-07-28T09:00:00.000Z" })
];

async function render(over: Partial<Parameters<typeof OverviewView>[0]> = {}): Promise<HTMLElement> {
  const { host } = await mountAsync(
    <MemoryRouter>
      <OverviewView
        stats={STATS}
        justLearned={JUST_LEARNED}
        lastDream={LAST_DREAM}
        loading={false}
        onRunDream={() => {}}
        running={false}
        {...over}
      />
    </MemoryRouter>
  );
  return host;
}

const titles = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('[data-slot="section-title"]')).map((t) => t.textContent);

// Throws by name on a miss: a renamed section then fails as "no section titled
// X", not as a TypeError on the next property read.
const sectionByTitle = (el: HTMLElement, title: string): HTMLElement => {
  const section = Array.from(el.querySelectorAll("section")).find(
    (s) => s.querySelector('[data-slot="section-title"]')?.textContent === title
  );
  if (!section) throw new Error(`no section titled ${title}`);
  return section;
};

test("a run just requested disables Run now even while the last dream shows as finished", async () => {
  // `running` is the page's own in-flight flag; the batch it reads still says
  // finished until the next poll. The button must trust either signal.
  const el = await render({ running: true });
  expect(titles(el)[1]).toBe("Last dream");
  const button = sectionByTitle(el, "Last dream").querySelector('[data-slot="section-header"] button') as HTMLButtonElement;
  expect(button.textContent).toContain("Running");
  expect(button.disabled).toBe(true);
});

/**
 * The name-collision notice, which had no test and said "2 … both" whatever
 * the real number was.
 *
 * happy-dom performs no layout, so nothing here reads a box: the assertions are
 * the badge's text, the sentence, and where the links point.
 */
describe("name collisions", () => {
  /** STATS with these projects. */
  function stats(byProject: MemoryStatsResponse["byProject"]): MemoryStatsResponse {
    return { ...STATS, byProject };
  }

  /** The Overview with nothing learned and no dream, so the notice is all
   *  these stats add. */
  function renderStats(data: MemoryStatsResponse): Promise<HTMLElement> {
    return render({ stats: data, justLearned: [], lastDream: null });
  }

  /**
   * The notice, found by the sentence only it renders.
   *
   * The first match in document order is the block holding the text and the
   * doors; its parent adds the count badge and nothing else. Going one level
   * further reaches the whole card, which carries the maintenance backlog's own
   * link — a scope wide enough to make the link assertions below pass on
   * somebody else's anchor.
   */
  function collisionRow(page: HTMLElement): HTMLElement | undefined {
    return [...page.querySelectorAll("div")].find(
      (node) => (node.textContent ?? "").startsWith("projects share the name")
    )?.parentElement ?? undefined;
  }

  test("each colliding project gets its own way in, filtered to that project", async () => {
    // The other half of the old bug: one link, to Browse filtered to every
    // project-scoped memory, where each row prints the project *name* — so the
    // two arrived indistinguishable, which is what the reader clicked to resolve.
    const page = await renderStats(stats([
      { projectId: "p1", name: "project-3", count: 7 },
      { projectId: "p2", name: "project-3", count: 3 }
    ]));
    const links = [...collisionRow(page)!.querySelectorAll<HTMLButtonElement>("button[data-nav-to]")];
    expect(links.map((a) => a.textContent)).toEqual(["7 memories", "3 memories"]);
    // Distinct destinations, each naming its own project. Asserted as a pair
    // with the labels above: two links that read differently but point at the
    // same list would tell the reader nothing. The param is `project` — the URL
    // name, not the field name `browseHref` takes, which is `projectId`; reading
    // the wrong one returns null for both and the pair still looks equal.
    const target = (a: HTMLButtonElement) => {
      const params = new URL(a.dataset.navTo!, "http://x").searchParams;
      return `${params.get("view")}:${params.get("project")}`;
    };
    expect(links.map(target)).toEqual(["browse:p1", "browse:p2"]);
  });

});

test("Memories section renders KPI totals and four proportional doorways into Browse", async () => {
  const el = await render();
  const kpi = el.querySelector<HTMLElement>('[data-slot="memory-overview-kpi"]')!;
  expect(kpi.textContent).toContain("10");
  expect(kpi.textContent).toContain("live");
  expect(kpi.textContent).toContain("2 archived · 12 ever learned");

  const facets = [...el.querySelectorAll<HTMLButtonElement>('[data-slot="memory-overview-facets"] button[data-nav-to]')];
  expect(facets).toHaveLength(4);
  expect(facets.map((btn) => btn.dataset.navTo)).toEqual([
    "/memory?view=browse&type=preference",
    "/memory?view=browse&type=knowledge",
    "/memory?view=browse&scope=user",
    "/memory?view=browse&scope=project"
  ]);
  expect(facets[0]!.textContent).toContain("Preferences");
  expect(facets[0]!.textContent).toContain("57%");
  expect(facets[3]!.textContent).toContain("In 2 projects");
  expect(facets[3]!.textContent).toContain("80%");
});
