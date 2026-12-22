import { useMemo } from "react";
import { NavButton } from "@/components/NavButton";
import { useNow } from "@/hooks/useNow";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useManagerThreadsStore } from "@/store/manager-threads";
import type { Project } from "@/store/projects";
import { useTaskBoardStore } from "@/store/task-board";
import { ProjectActionsMenu, type ProjectOrdering } from "./ProjectActionsMenu";
import { activeWorkers, countText, projectOpenTasks, workersInProjectDir } from "./project-overview";
import { RestoreButton, SessionMissing } from "./ProjectSession";

/** Desktop 5-column grid shared by the Projects header and each row from 44rem
 *  up: project, workers, open tasks, last activity, and tail actions (widened
 *  when any project offers an inline Restore button). */
export const PROJECT_ROW_GRID = "grid-cols-[minmax(0,1fr)_6.75rem_6.75rem_5.25rem_2rem] items-center gap-3 px-3.5";
export const PROJECT_ROW_GRID_WITH_RESTORE = "grid-cols-[minmax(0,1fr)_6.75rem_6.75rem_5.25rem_9rem] items-center gap-3 px-3.5";

/** When the project's threads were last active, open and archived (an
 *  archive is not activity); null with none. */
function useLastActivity(projectName: string): string | null {
  const open = useManagerThreadsStore((s) => s.threads);
  const archived = useManagerThreadsStore((s) => s.archived);
  return useMemo(() => {
    let last: string | null = null;
    for (const thread of open.values()) if (thread.projects.includes(projectName) && (!last || thread.lastActivityAt > last)) last = thread.lastActivityAt;
    for (const thread of archived) if (thread.projects.includes(projectName) && (!last || thread.lastActivityAt > last)) last = thread.lastActivityAt;
    return last;
  }, [open, archived, projectName]);
}

/**
 * A project on the Projects page: its name (the link to its page, over the
 * whole row) and folder, how many workers it has, its open tasks, when its
 * threads were last active; its session warning, Restore and ⋯ menu above
 * the link. From 44rem up, columns align under the table header; on narrower
 * panes and phones, facts stack under the folder so the project name keeps room.
 */
export function ProjectRow({ project, ordering, gridClass = PROJECT_ROW_GRID }: {
  project: Project;
  ordering: ProjectOrdering;
  gridClass?: string;
}) {
  const tasks = useTaskBoardStore((s) => s.tasks);
  const openTasks = useMemo(() => projectOpenTasks(tasks?.values() ?? [], project.name).length, [tasks, project.name]);
  const working = activeWorkers(project).length;
  const last = useLastActivity(project.name);
  const now = useNow();
  const workingText = working > 0 ? countText(working, "working", "working") : null;
  const taskText = openTasks > 0 ? countText(openTasks, "open task", "open tasks") : null;
  const lastText = last ? formatRelativeTime(last, now) : null;

  return (
    <li
      data-slot="project-row"
      data-project-id={project.id}
      className={cn(
        "relative isolate flex min-w-0 items-center gap-3 border-t border-border-soft py-2.5 pr-3 pl-3.5 transition-colors first:border-t-0 hover:bg-sel/60 @[44rem]:grid @[44rem]:min-h-[58px]",
        gridClass
      )}
    >
      {/* Below 44rem: stacked name + folder + inline facts. `relative` keeps
          the row link's ::after clear of the trailing Restore/⋯ touch buttons
          on mobile; from 44rem up `contents` promotes the blocks into the grid
          so the link spans the whole row. */}
      <div className="relative flex min-w-0 flex-1 flex-col gap-1 @[44rem]:contents">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <NavButton
              to={`/projects/${encodeURIComponent(project.tmuxSessionName)}`}
              data-slot="project-row-name"
              title={project.workingDir ? `${project.name} — ${project.workingDir}` : project.name}
              // The name truncates inside its own span so overflow:hidden never
              // clips the ::after hit area stretched over the row; flex-1 keeps
              // the button stretched across the available column width.
              className="flex min-w-0 flex-1 text-[13px] font-medium text-foreground after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-sm focus-visible:after:ring-1 focus-visible:after:ring-inset focus-visible:after:ring-ring"
            >
              <span className="min-w-0 truncate">{project.name}</span>
            </NavButton>
            {project.tmuxStatus === "gone" && (
              <span className="relative z-10 inline-flex shrink-0">
                <SessionMissing project={project} />
              </span>
            )}
          </div>
          <span data-slot="project-row-folder" className="min-w-0 truncate font-mono text-2xs text-faint">{project.workingDir}</span>
        </div>

        <div className={cn("flex-wrap items-center gap-x-3 gap-y-1 text-2xs @[44rem]:contents", (workingText || taskText || lastText) ? "flex" : "hidden")}>
          <div className={cn("items-center", workingText ? "flex" : "hidden @[44rem]:flex")}>
            {workingText ? (
              <span
                data-slot="project-row-fact"
                className="inline-flex items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--live)_var(--pill-mix),transparent)] px-2 py-px text-2xs font-medium leading-[18px] whitespace-nowrap tabular-nums text-live"
              >
                <span aria-hidden className="size-1.5 rounded-full bg-current animate-working" />
                {workingText}
              </span>
            ) : (
              <span data-slot="project-row-fact" className="text-faint">
                <span aria-hidden>—</span>
                <span className="sr-only">No workers</span>
              </span>
            )}
          </div>
          <div className={cn("items-center", taskText ? "flex" : "hidden @[44rem]:flex")}>
            {taskText ? (
              <span data-slot="project-row-fact" className="whitespace-nowrap font-medium tabular-nums text-foreground">
                {taskText}
              </span>
            ) : (
              <span data-slot="project-row-fact" className="text-faint">
                <span aria-hidden>—</span>
                <span className="sr-only">No open tasks</span>
              </span>
            )}
          </div>
          <div className={cn("items-center @[44rem]:justify-end", lastText ? "flex" : "hidden @[44rem]:flex")}>
            {lastText ? (
              <span data-slot="project-row-fact" className="num whitespace-nowrap text-faint">
                {lastText}
              </span>
            ) : (
              <span aria-hidden className="hidden text-faint @[44rem]:inline">—</span>
            )}
          </div>
        </div>
      </div>

      {/* 8px apart: on a touch screen Restore's and ⋯'s 44px areas then meet without overlapping. */}
      <div className="relative z-10 flex shrink-0 items-center justify-end gap-2">
        <RestoreButton project={project} />
        <ProjectActionsMenu
          projectId={project.id}
          projectName={project.name}
          workingDir={project.workingDir}
          inProjectWorkers={workersInProjectDir(project)}
          hasTmuxSession={project.tmuxStatus !== "gone"}
          ordering={ordering}
        />
      </div>
    </li>
  );
}
