import { useMemo } from "react";
import { cn } from "@/lib/utils";
import type { TaskDto } from "@shared/api/task-board";
import { TaskGroup } from "./ListView";
import { TaskRow } from "./TaskRow";
import { byDue, DUE_GROUPS, dueGroupOf, isOpen, localDay } from "./task-format";

/** The open tasks as an agenda: Overdue, Today, This week, Later, No due
 *  date; a group with none is left out. */
export function DueView({ tasks, selected, agentName, now, onOpen, bounded = false }: {
  tasks: readonly TaskDto[];
  selected: string | null;
  agentName: string;
  now: number;
  onOpen: (id: string) => void;
  bounded?: boolean;
}) {
  const today = localDay(now);
  const { openCount, grouped } = useMemo(() => {
    const open = tasks.filter(isOpen).sort(byDue);
    const byGroup = new Map<string, TaskDto[]>();
    for (const group of DUE_GROUPS) byGroup.set(group.id, []);
    for (const task of open) {
      byGroup.get(dueGroupOf(task, today))?.push(task);
    }
    return { openCount: open.length, grouped: byGroup };
  }, [tasks, today]);
  if (openCount === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 py-12">
        <p data-slot="tasks-due-empty" className="text-center text-sm text-muted-foreground">
          No open tasks.
        </p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto px-4 pt-3 pb-6 md:px-6">
      <div className={cn("flex w-full flex-col gap-5", bounded && "mx-auto max-w-[1040px]")}>
      {DUE_GROUPS.map((group) => {
        const items = grouped.get(group.id) ?? [];
        if (items.length === 0) return null;
        return (
          <TaskGroup
            key={group.id}
            id={group.id}
            heading={group.label}
            count={items.length}
            tone={group.id === "overdue" ? "flex items-center gap-2 px-0.5 text-[13px] font-semibold text-destructive" : undefined}
          >
            {items.map((task) => <TaskRow key={task.id} task={task} selected={task.id === selected} agentName={agentName} now={now} onOpen={onOpen} />)}
          </TaskGroup>
        );
      })}
      </div>
    </div>
  );
}
