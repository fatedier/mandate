import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { useProjectsStore } from "@/store/projects";
import { NewProjectDialog } from "@/routes/projects/NewProjectDialog";
import { ProjectRow } from "@/routes/projects/ProjectRow";
import { PaneHeaderActions } from "@/shell/pane-header-slots";
import { LoadingLine, StateAction, StateMessage } from "@/components/ViewState";
import { useProjectsArrival } from "@/hooks/useProjectsArrival";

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

  const column = "mx-auto flex w-full max-w-[1040px] flex-col gap-7 px-4 pt-1 pointer-coarse:pt-2 pb-6 md:px-8";
  // Before the projects arrive, none is not yet "No projects yet".
  if (arrival !== "loaded") {
    return (
      <div className={column}>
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
      {projects.length === 0 && (
        <div data-slot="projects-empty" className="rounded-lg border border-border-soft bg-panel p-4 md:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">No projects yet</h2>
              <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
                Add one with New project.
              </p>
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
          {/* One row per project, each leading to the project's page; a
              container, so a row lays out by the list's width (a pane), not the screen's. */}
          <ul data-slot="project-list" className="@container overflow-hidden rounded-lg border border-border-soft bg-panel">
            {projects.map((project, index) => (
              <ProjectRow
                key={project.id}
                project={project}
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
        </>
      )}
    </div>
  );
}
