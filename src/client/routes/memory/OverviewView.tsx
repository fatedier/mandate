import { useState, type ReactNode } from "react";
import { ChevronRight, Play } from "lucide-react";
import type { MemoryBriefDto, MemoryDreamRunDto, MemoryEntryDto, MemoryStatsResponse } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { Section, SectionLink, SectionRow } from "@/components/Section";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { InlineError } from "@/components/ViewState";
import { formatRelativeTime } from "@/lib/format";
import { formatDreamDuration, type DreamBatch } from "./dream/memory-run-model";
import { DreamPartitionPill } from "./dream/shared";
import { partitionTally } from "./dream/helpers";
import { useRunDialog } from "./dream/use-run-dialog";
import { BriefsSection } from "./BriefsSection";
import { MemoryDetailDialog } from "./MemoryEntryDetail";
import { browseHref } from "./memory-filters";
import { entryFacets, previewText, projectNameResolver } from "./memory-entry";

/**
 * The landing view: what state the store is in, and a way into whatever you
 * want to do about it.
 *
 * Every section is a doorway. That is the whole design — Overview deliberately
 * lists nothing at length, because the moment it grows a scrolling list it has
 * become Browse with worse filters. If something here needs more than a few
 * rows to say, it belongs behind one of these links.
 */
export function OverviewView({
  stats,
  briefs = null,
  justLearned,
  lastDream,
  loading,
  onRunDream,
  running,
  dreamError = null,
  error = null,
  onRetry
}: {
  stats: MemoryStatsResponse | null;
  /** The briefs; null until they are read. */
  briefs?: MemoryBriefDto[] | null;
  justLearned: MemoryEntryDto[];
  lastDream: DreamBatch | null;
  loading: boolean;
  onRunDream: () => void;
  running: boolean;
  /** Why the last Run now did not start. */
  dreamError?: string | null;
  /** Why the last read failed, until one succeeds. */
  error?: string | null;
  onRetry?: () => void;
}) {
  const [openEntry, setOpenEntry] = useState<MemoryEntryDto | null>(null);
  if (!stats) {
    if (loading) return <OverviewSkeleton />;
    return error ? <InlineError detail={error} onRetry={onRetry}>Couldn't load memory.</InlineError> : null;
  }

  const resolveProject = projectNameResolver(stats);
  const collisions = duplicateProjectNames(stats);

  return (
    <div className="flex flex-col gap-6">
      {error && (
        <InlineError detail={error} onRetry={onRetry}>
          Couldn't refresh memory. Showing the last loaded figures.
        </InlineError>
      )}
      {collisions.length > 0 && (
        <Section title="Project names">
          {collisions.map((collision) => (
            <NameCollisionRow key={collision.name} collision={collision} />
          ))}
        </Section>
      )}

      {/* `grid-cols-1` spelled out: the implicit single track is `auto`, which
          sized to the widest line inside and pushed the page to 6,777px on a
          phone. An explicit 1fr track is bounded by the column. */}
      <div className="grid grid-cols-1 items-start gap-6 @min-[52rem]:grid-cols-2">
        <MemoriesSection stats={stats} />
        <LastDreamSection lastDream={lastDream} running={running} onRunDream={onRunDream} dreamError={dreamError} resolveProject={resolveProject} />
      </div>

      {briefs && <BriefsSection briefs={briefs} stats={stats} />}

      <Section
        title="Just learned"
        meta="newest first"
        trailing={<SectionLink to="/memory?view=activity">Full activity</SectionLink>}
      >
        {justLearned.length === 0 ? (
          <EmptyRow>Nothing learned yet.</EmptyRow>
        ) : (
          justLearned.map((entry) => (
            <SectionRow key={entry.id} minH="52" className="items-start p-0">
              <button
                type="button"
                onClick={() => setOpenEntry(entry)}
                className="flex min-h-13 min-w-0 flex-1 items-start gap-3 self-stretch px-3.5 py-2.5 text-left transition-colors hover:bg-sel"
              >
                <span className="num font-mono w-[52px] shrink-0 pt-0.5 text-2xs text-faint">
                  {formatRelativeTime(entry.createdAt)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-2xs text-chrome">{entryFacets(entry, resolveProject)}</span>
                  <span data-slot="memory-preview" className="mt-0.5 line-clamp-2 break-words text-xs leading-relaxed text-foreground">
                    {previewText(entry.content)}
                  </span>
                </span>
              </button>
            </SectionRow>
          ))
        )}
      </Section>
      <MemoryDetailDialog
        entry={openEntry}
        open={openEntry !== null}
        onOpenChange={(open) => !open && setOpenEntry(null)}
        resolveProject={resolveProject}
      />
    </div>
  );
}

/** One quiet row for a section with nothing to list. */
function EmptyRow({ children }: { children: ReactNode }) {
  return (
    <SectionRow>
      <span className="text-2xs text-faint">{children}</span>
    </SectionRow>
  );
}


/**
 * Names carried by more than one project, with the projects themselves.
 *
 * The projects and not just the count, because the id is the only thing that
 * differs and the row's whole job is to lead somewhere the two come apart.
 * `byProject` counts available memories only, so an archived project cannot
 * appear here — its memories were archived with it — and a name shared with a
 * dead project is not a collision anyone can act on.
 */
interface NameCollision {
  name: string;
  projects: MemoryStatsResponse["byProject"];
}

function duplicateProjectNames(stats: MemoryStatsResponse): NameCollision[] {
  const seen = new Map<string, MemoryStatsResponse["byProject"]>();
  for (const project of stats.byProject) {
    const group = seen.get(project.name);
    if (group) group.push(project);
    else seen.set(project.name, [project]);
  }
  return [...seen.entries()]
    .filter(([, projects]) => projects.length > 1)
    .map(([name, projects]) => ({ name, projects }));
}

/**
 * One name, and a way into each project holding it.
 *
 * The count is the real one: a three-way collision is not a pair.
 *
 * One door per project rather than one saying "tell them apart": Browse
 * filtered to every project memory prints `entryLocation` on each row — the
 * project *name* — so the projects would arrive indistinguishable, which is
 * what the reader came to resolve. Filtering by
 * `projectId` is what actually separates them, and the memory counts are the
 * one visible difference between two projects that share everything else.
 */
function NameCollisionRow({ collision }: { collision: NameCollision }) {
  return (
    <Attention
      count={collision.projects.length}
      text={
        <>
          projects share the name{" "}
          <code className="font-mono text-foreground">{collision.name}</code>
        </>
      }
      doors={collision.projects.map((project) => ({
        key: project.projectId,
        label: `${project.count} ${project.count === 1 ? "memory" : "memories"}`,
        href: browseHref({ projectId: project.projectId })
      }))}
    />
  );
}

function Attention({
  count,
  text,
  doors
}: {
  count: number;
  text: ReactNode;
  /** One or more ways out. A row with several is why this is a list rather
   *  than the single label-and-href it started as. */
  doors: Array<{ key: string; label: string; href: string }>;
}) {
  return (
    <SectionRow minH="44" className="items-start py-2.5">
      {/* The count is the sentence's first word — "2" then "projects share
          the name project-3" — so it sits on the text's first line, not centred
          against the doors below. */}
      <span className="num w-7 shrink-0 text-xs font-semibold">{count}</span>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">{text}</div>
        <div className="flex flex-wrap items-center gap-x-3">
          {doors.map((door) => (
            // On a touch screen each link is a 44px line of its own: wrapped
            // lines sit edge to edge, and the panel clips the last.
            <NavButton
              key={door.key}
              to={door.href}
              className="hit relative text-2xs text-foreground underline decoration-border underline-offset-[3px] pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
            >
              {door.label}
            </NavButton>
          ))}
        </div>
      </div>
    </SectionRow>
  );
}

/** The store's size: live/archived totals and clickable proportional doorways
 *  by type and scope, balancing visual weight beside Last dream. */
function MemoriesSection({ stats }: { stats: MemoryStatsResponse }) {
  const { available, archived, total } = stats.totals;
  const projects = stats.byProject.filter((project) => project.count > 0).length;
  const typeTotal = stats.byType.preference + stats.byType.knowledge;
  const scopeTotal = stats.byScope.user + stats.byScope.project;
  const pct = (value: number, whole: number) => (whole > 0 ? Math.round((value / whole) * 100) : 0);

  const facets: Array<{
    key: string;
    label: string;
    value: number;
    share: number;
    href: string;
    primary: boolean;
  }> = [
    {
      key: "preference",
      label: "Preferences",
      value: stats.byType.preference,
      share: pct(stats.byType.preference, typeTotal),
      href: browseHref({ type: "preference" }),
      primary: true
    },
    {
      key: "knowledge",
      label: "Knowledge",
      value: stats.byType.knowledge,
      share: pct(stats.byType.knowledge, typeTotal),
      href: browseHref({ type: "knowledge" }),
      primary: true
    },
    {
      key: "user",
      label: "Yours",
      value: stats.byScope.user,
      share: pct(stats.byScope.user, scopeTotal),
      href: browseHref({ scope: "user" }),
      primary: false
    },
    {
      key: "project",
      label: `In ${projects} ${projects === 1 ? "project" : "projects"}`,
      value: stats.byScope.project,
      share: pct(stats.byScope.project, scopeTotal),
      href: browseHref({ scope: "project" }),
      primary: false
    }
  ];

  return (
    <Section
      title="Memories"
      trailing={<SectionLink to="/memory?view=browse">Browse all</SectionLink>}
    >
      <div
        data-slot="memory-overview-kpi"
        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 bg-sel/25 px-3.5 py-3"
      >
        <div className="flex items-baseline gap-1.5">
          <span className="num text-xl font-semibold leading-none text-foreground">
            {available.toLocaleString()}
          </span>{" "}
          <span className="text-2xs text-faint">live</span>
        </div>
        <span className="num text-2xs text-faint">
          {archived.toLocaleString()} archived · {total.toLocaleString()} ever learned
        </span>
      </div>
      <div
        data-slot="memory-overview-facets"
        className="grid grid-cols-2 border-t border-border-soft"
      >
        {facets.map((facet, idx) => (
          <NavButton
            key={facet.key}
            to={facet.href}
            className={
              "flex min-w-0 flex-col gap-1.5 px-3 py-2.5 text-left transition-colors hover:bg-sel pointer-coarse:min-h-12 " +
              (idx % 2 === 0 ? "border-r border-border-soft " : "") +
              (idx < 2 ? "border-b border-border-soft" : "")
            }
          >
            <span className="flex min-w-0 items-baseline justify-between gap-1.5">
              <span className="min-w-0 truncate text-2xs text-muted-foreground">{facet.label}</span>{" "}
              <span className="num shrink-0 text-xs font-semibold text-foreground">
                {facet.value.toLocaleString()}{" "}
                <span className="ml-0.5 text-[10.5px] font-normal text-faint">{facet.share}%</span>
              </span>
            </span>
            <span aria-hidden className="block h-1 w-full overflow-hidden rounded-full bg-sel">
              <span
                style={{ width: `${facet.share}%` }}
                className={
                  facet.primary
                    ? "block h-full rounded-full bg-primary/70"
                    : "block h-full rounded-full bg-chrome/50"
                }
              />
            </span>
          </NavButton>
        ))}
      </div>
    </Section>
  );
}

/** The last maintenance pass, or the one running now: one row per partition,
 *  each opening that partition's run, and a way to start one. */
function LastDreamSection({ lastDream, running, onRunDream, dreamError, resolveProject }: {
  lastDream: DreamBatch | null;
  running: boolean;
  onRunDream: () => void;
  dreamError: string | null;
  resolveProject: (projectId: string) => string | undefined;
}) {
  const runDialog = useRunDialog(resolveProject);
  const dreamActive = running || Boolean(lastDream?.running);
  const duration = lastDream ? formatDreamDuration(lastDream.startedAt, lastDream.finishedAt) : "";
  return (
    <Section
      title={lastDream?.running ? "Dreaming now" : "Last dream"}
      meta={lastDream ? [formatRelativeTime(lastDream.startedAt), duration].filter(Boolean).join(" · ") : undefined}
      trailing={
        <Button variant="outline" size="xs" disabled={dreamActive} onClick={onRunDream}>
          <Play className="size-3" />
          {dreamActive ? "Running…" : "Run now"}
        </Button>
      }
    >
      {lastDream ? (
        lastDream.runs.map((run) => <PartitionRow key={run.id} run={run} onOpen={() => void runDialog.openRun(run)} />)
      ) : (
        <EmptyRow>No maintenance has run yet.</EmptyRow>
      )}
      {dreamError && (
        <SectionRow>
          <span className="text-2xs text-destructive">{dreamError}</span>
        </SectionRow>
      )}
      {runDialog.error && (
        <SectionRow>
          <span className="text-2xs text-destructive">{runDialog.error}</span>
        </SectionRow>
      )}
      {runDialog.dialog}
    </Section>
  );
}

function PartitionRow({ run, onOpen }: { run: MemoryDreamRunDto; onOpen: () => void }) {
  const took = formatDreamDuration(run.startedAt, run.finishedAt);
  return (
    <SectionRow className="p-0">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-10 min-w-0 flex-1 items-center gap-3 self-stretch px-3.5 py-1.5 text-left transition-colors hover:bg-sel"
      >
        {/* On a narrow phone the name gives way before the tally does. */}
        <DreamPartitionPill run={run} className="min-w-0 shrink" />
        <span className="flex min-w-0 flex-1 items-center gap-2 text-xs">
          {/* Motion means real activity: a run in flight is exactly that. */}
          {run.status === "running" && (
            <span aria-hidden className="block h-1.5 w-1.5 shrink-0 rounded-full bg-live animate-live" />
          )}
          <span className="truncate">{partitionTally(run)}</span>
        </span>
        {took && <span data-slot="run-took" className="num shrink-0 text-2xs text-faint @max-[24rem]:hidden">took {took}</span>}
        <ChevronRight aria-hidden className="size-3 shrink-0 text-chrome" />
      </button>
    </SectionRow>
  );
}

/** Header lines + panels in --sel: the shape the loaded view will have. */
function OverviewSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <Section title={<Skeleton className="h-3 w-16 rounded-xs bg-sel" />}>
        <div className="flex flex-col gap-3 p-3.5">
          <Skeleton className="h-2 w-full rounded-full bg-sel" />
          <Skeleton className="h-3 w-64 rounded-xs bg-sel" />
        </div>
      </Section>
      <Section title={<Skeleton className="h-3 w-32 rounded-xs bg-sel" />}>
        <div className="flex flex-col gap-3 p-3.5">
          <Skeleton className="h-3.5 w-[90%] rounded-xs bg-sel" />
          <Skeleton className="h-3.5 w-[70%] rounded-xs bg-sel" />
          <Skeleton className="h-3.5 w-[55%] rounded-xs bg-sel" />
        </div>
      </Section>
    </div>
  );
}
