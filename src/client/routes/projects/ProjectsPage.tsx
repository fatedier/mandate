import { useMemo } from "react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { useProjectsStore } from "@/store/projects";
import { NewProjectDialog } from "@/routes/projects/NewProjectDialog";
import { PROJECT_ROW_GRID, PROJECT_ROW_GRID_WITH_RESTORE, ProjectRow } from "@/routes/projects/ProjectRow";
import { activeWorkers } from "@/routes/projects/project-overview";
import { useHasPaneHeaderTitleSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { LoadingLine, StateAction, StateMessage } from "@/components/ViewState";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useProjectsArrival } from "@/hooks/useProjectsArrival";
import { cn } from "@/lib/utils";

function swapProjectId(projectIds: string[], projectId: string, direction: 1 | -1): string[] | null {
  const idx = projectIds.indexOf(projectId);
  if (idx < 0) return null;
  const swap = idx + direction;
  if (swap < 0 || swap >= projectIds.length) return null;
  const next = [...projectIds];
  [next[idx], next[swap]] = [next[swap]!, next[idx]!];
  return next;
}

function sendProjectToTop(projectIds: string[], projectId: string): string[] | null {
  const idx = projectIds.indexOf(projectId);
  if (idx <= 0) return null;
  const next = [...projectIds];
  const [item] = next.splice(idx, 1);
  if (!item) return null;
  next.unshift(item);
  return next;
}

export function ProjectsPage() {
  const projects = useProjectsStore((s) => s.projects);
  const reorderProjects = useProjectsStore((s) => s.reorderProjects);
  const reordering = useProjectsStore((s) => s.reordering);
  const arrival = useProjectsArrival();


  function moveProject(projectId: string, direction: 1 | -1) {
    const nextIds = swapProjectId(projects.map((project) => project.id), projectId, direction);
    if (nextIds) void reorderProjects(nextIds);
  }

  function moveProjectToTop(projectId: string) {
    const nextIds = sendProjectToTop(projects.map((project) => project.id), projectId);
    if (nextIds) void reorderProjects(nextIds);
  }

  const totalWorking = useMemo(
    () => projects.reduce((sum, project) => sum + activeWorkers(project).length, 0),
    [projects]
  );
  const phone = useIsMobile();
  const hasTitleSlot = useHasPaneHeaderTitleSlot();
  const summaryInHeader = !phone && hasTitleSlot && arrival === "loaded" && projects.length > 0;
  const hasRestoreAction = projects.some((p) => p.tmuxStatus === "gone" && p.ownership === "app");
  const gridClass = hasRestoreAction ? PROJECT_ROW_GRID_WITH_RESTORE : PROJECT_ROW_GRID;

  const summary = (
    <span data-slot="projects-summary" className="shrink-0 text-xs tabular-nums text-faint">
      {projects.length} {projects.length === 1 ? "project" : "projects"}
      {" · "}
      {totalWorking > 0
        ? <span className="font-medium text-live">{totalWorking} working</span>
        : "All idle"}
    </span>
  );

  const column = "mx-auto flex w-full max-w-[1040px] flex-col gap-3 px-4 pt-2 pointer-coarse:pt-2 pb-6 md:px-8";
  const headerTitle = (
    <PaneHeaderTitle>
      <div className="flex min-w-0 items-baseline gap-2.5">
        <h1 className="truncate text-sm font-semibold text-foreground">Projects</h1>
        {summaryInHeader && (
          <>
            <span aria-hidden className="h-3 w-px self-center bg-border-soft" />
            {summary}
          </>
        )}
      </div>
    </PaneHeaderTitle>
  );
  // Before the projects arrive, none is not yet "No projects yet".
  if (arrival !== "loaded") {
    return (
      <div className={column}>
        {headerTitle}
        {arrival === "late" ? (
          <StateMessage title="Couldn't load projects" heading="h1" action={<StateAction onClick={() => window.location.reload()}>Retry</StateAction>}>
            The list of projects hasn't arrived from Mandate. Check that it's running.
          </StateMessage>
        ) : <LoadingLine />}
      </div>
    );
  }

  return (
    <div className={column}>
      {headerTitle}
      {projects.length === 0 && (
        <div data-slot="projects-empty" className="rounded-lg border border-border-soft bg-panel p-4 md:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">No projects yet</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
              <Button variant="outline" asChild>
                <NavButton to="/settings">Settings</NavButton>
              </Button>
              <NewProjectDialog />
            </div>
          </div>
        </div>
      )}
      {projects.length > 0 && (
        <>
          <PaneHeaderActions>
            <NewProjectDialog triggerVariant="outline" triggerSize="xs" />
          </PaneHeaderActions>
          {!summaryInHeader && (
            <div className="flex min-h-7 items-center gap-2">
              {summary}
            </div>
          )}
          {/* One row per project, each leading to the project's page; a
              container, so a row lays out by the list's width (a pane), not the screen's. */}
          <div className="@container overflow-hidden rounded-lg border border-border-soft bg-panel">
            <div
              data-slot="projects-head"
              className={cn(
                "hidden border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] py-[7px] text-2xs font-medium text-faint @[44rem]:grid",
                gridClass
              )}
            >
              <span>Project</span>
              <span>Workers</span>
              <span>Open tasks</span>
              <span className="text-right">Activity</span>
              <span aria-hidden />
            </div>
            <ul data-slot="project-list">
              {projects.map((project, index) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  gridClass={gridClass}
                  ordering={{
                    canMoveUp: !reordering && index > 0,
                    canMoveDown: !reordering && index < projects.length - 1,
                    onMoveToTop: () => moveProjectToTop(project.id),
                    onMoveUp: () => moveProject(project.id, -1),
                    onMoveDown: () => moveProject(project.id, 1)
                  }}
                />
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
