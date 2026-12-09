import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { TaskDto, TaskStatus } from "@shared/api/task-board";
import { TASK_STATUS_LABEL } from "@shared/task-board";
import { Fold } from "@/components/Fold";
import { RelativeTime } from "@/components/RelativeTime";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import { TaskStatusIcon } from "@/routes/task-board/TaskStatusIcon";
import { formatDueLabel, isOpen } from "@/routes/task-board/task-format";
import { LINE } from "./WorkersOverview";

/** The work under way first, then what waits, then what is finished. */
const SHOWN: readonly TaskStatus[] = ["progress", "review", "todo", "backlog", "done"];

/**
 * A thread's Tasks tab: the tasks linked to it, under their status, as the
 * Workers tab lists its workers; Cancelled is kept behind its count. A line
 * shows the task's due day while it is open and has one, else when it came
 * into its status.
 */
export function ThreadTasksOverview({ tasks, onOpen }: { tasks: readonly TaskDto[]; onOpen: (taskId: string) => void }) {
  const now = useNow();
  const [showCancelled, setShowCancelled] = useState(false);
  const line = (task: TaskDto) => {
    const due = task.dueDate && isOpen(task) ? formatDueLabel(task.dueDate, task.dueTime, now) : null;
    return (
      <button key={task.id} type="button" data-slot="thread-task" data-task-id={task.id} onClick={() => onOpen(task.id)} className={LINE}>
        <TaskStatusIcon status={task.status} className="size-3.5" />
        <span data-slot="thread-task-title" className="min-w-0 flex-1 truncate font-medium text-foreground">{task.title}</span>
        {isOpen(task) && task.marks.needsYou && <span className="shrink-0 text-2xs font-medium text-status-input-fg">Needs you</span>}
        {due
          ? <span className={cn("ml-auto shrink-0", due.tone === "overdue" ? "text-destructive" : "text-faint")}>{due.short}</span>
          : <span className="ml-auto shrink-0 text-faint"><RelativeTime value={task.statusAt} /></span>}
      </button>
    );
  };
  const cancelled = tasks.filter((task) => task.status === "cancelled");
  return (
    <div data-slot="thread-tasks" className="flex flex-col gap-4 overflow-y-auto p-3">
      {SHOWN.map((status) => {
        const group = tasks.filter((task) => task.status === status);
        if (group.length === 0) return null;
        return (
          <section key={status} aria-label={TASK_STATUS_LABEL[status]} className="flex flex-col gap-1">
            <h3 className="label-group px-2">{TASK_STATUS_LABEL[status]}<span className="num whitespace-pre text-faint"> · {group.length}</span></h3>
            <div className="flex flex-col gap-0.5">{group.map(line)}</div>
          </section>
        );
      })}
      {cancelled.length > 0 && (
        <section aria-label={TASK_STATUS_LABEL.cancelled} className="flex flex-col gap-1">
          <button type="button" aria-expanded={showCancelled} onClick={() => setShowCancelled((was) => !was)} className="flex items-center gap-1 px-1 text-2xs text-chrome hover:text-foreground pointer-coarse:min-h-11">
            <ChevronRight className={cn("h-3 w-3 transition-transform", showCancelled && "rotate-90")} />
            {TASK_STATUS_LABEL.cancelled}<span className="num whitespace-pre"> · {cancelled.length}</span>
          </button>
          <Fold open={showCancelled}>
            <div className="flex flex-col gap-0.5">{cancelled.map(line)}</div>
          </Fold>
        </section>
      )}
    </div>
  );
}
