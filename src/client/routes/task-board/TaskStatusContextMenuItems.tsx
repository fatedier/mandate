import { Fragment } from "react";
import { toast } from "sonner";
import { Check } from "lucide-react";
import {
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger
} from "@/components/ui/context-menu";
import { useTaskBoardStore } from "@/store/task-board";
import { errorText } from "@shared/error-text";
import { TASK_STATUS_LABEL, TASK_STATUSES } from "@shared/task-board";
import type { TaskStatus } from "@shared/api/task-board";
import { TaskStatusIcon } from "./TaskStatusIcon";

/** Compact `Status ▸` submenu for a task chip's context menu (right-click or
 *  touch long-press in chat), matching TaskActions on the task board. */
export function TaskStatusContextMenuItems({ id }: { id: string }) {
  const currentStatus = useTaskBoardStore((s) => s.tasks?.get(id)?.status ?? null);
  if (!currentStatus) return null;
  const setStatus = (value: string) => {
    const status = value as TaskStatus;
    if (status === currentStatus) return;
    void useTaskBoardStore.getState().patch(id, { status }).catch((err: unknown) => toast.error(errorText(err)));
  };
  return (
    <>
      <ContextMenuSeparator />
      <ContextMenuSub>
        <ContextMenuSubTrigger data-slot="task-status-trigger">
          <TaskStatusIcon status={currentStatus} />
          <span>Status</span>
        </ContextMenuSubTrigger>
        <ContextMenuSubContent data-slot="task-status-submenu">
          <ContextMenuRadioGroup value={currentStatus} onValueChange={setStatus}>
            {TASK_STATUSES.map((status) => (
              <Fragment key={status}>
                {status === "cancelled" && <ContextMenuSeparator />}
                <ContextMenuRadioItem
                  value={status}
                  data-slot="task-status-item"
                  data-status={status}
                >
                  <TaskStatusIcon status={status} />
                  <span>{TASK_STATUS_LABEL[status]}</span>
                  {status === currentStatus && <Check aria-hidden className="ml-auto size-3.5" />}
                </ContextMenuRadioItem>
              </Fragment>
            ))}
          </ContextMenuRadioGroup>
        </ContextMenuSubContent>
      </ContextMenuSub>
    </>
  );
}
