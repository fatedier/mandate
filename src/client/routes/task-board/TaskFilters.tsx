import { Cog } from "lucide-react";
import {
  FilterClearButton,
  FilterDesktopBar,
  FilterMenuChoices,
  FilterPhoneSheet,
  FilterSheetChoices,
  type FilterChoice,
  type FilterChoicesProps,
  type FilterGroupItem
} from "@/components/FilterParts";
import { NO_VALUE } from "@/lib/filter-parts";
import { useTaskBoardStore, type DueFilter } from "@/store/task-board";
import type { TaskDto } from "@shared/api/task-board";
import { boardLabels } from "./task-format";

const DUE_CHOICES: ReadonlyArray<FilterChoice<DueFilter>> = [
  { id: "overdue", label: "Overdue" },
  { id: "week", label: "This week" },
  { id: "none", label: "No due date" }
];

/** The two filters' choices and ticks: Label lists the board's labels,
 *  automatic ones first, then No label, under Select all; Due its three. */
function useTaskFilterGroups(tasks: readonly TaskDto[]): FilterGroupItem[] {
  const filters = useTaskBoardStore((s) => s.filters);
  const store = useTaskBoardStore.getState;
  const label: FilterChoicesProps = {
    choices: [
      ...boardLabels(tasks).map((l) => ({ id: l.name, label: <>{l.auto && <Cog aria-hidden className="size-3.5 text-live" />}{l.name}</> })),
      { id: NO_VALUE, label: "No label" }
    ],
    ticked: (name) => filters.labels.some((l) => l.toLowerCase() === name.toLowerCase()),
    onToggle: (name) => store().toggleLabelFilter(name),
    onTickOnly: (names) => store().setLabelFilter(names)
  };
  const due: FilterChoicesProps<DueFilter> = {
    choices: DUE_CHOICES,
    ticked: (id) => filters.due.includes(id),
    onToggle: (id) => store().toggleDueFilter(id)
  };
  return [
    { slot: "task-filter-label", label: "Label", count: filters.labels.length, menu: <FilterMenuChoices {...label} />, sheet: <FilterSheetChoices {...label} /> },
    { slot: "task-filter-due", label: "Due", count: filters.due.length, menuClassName: "min-w-40", menu: <FilterMenuChoices {...due} />, sheet: <FilterSheetChoices {...due} /> }
  ];
}

const clearTaskFilters = () => useTaskBoardStore.getState().clearFilters();

/** Clear filters, as the bar and the empty board say it. */
export function ClearFilters({ className }: { className?: string }) {
  return <FilterClearButton onClear={clearTaskFilters} className={className} />;
}

/** The board's filter bar on a desktop: Label and Due, each a menu of
 *  checkboxes; Clear filters while any is ticked. */
export function TaskFilterBar({ tasks }: { tasks: readonly TaskDto[] }) {
  return <FilterDesktopBar groups={useTaskFilterGroups(tasks)} onClear={clearTaskFilters} />;
}

/** A phone's one Filter button, with how many are ticked; it opens the
 *  same two groups in a sheet. */
export function TaskFilterPhone({ tasks }: { tasks: readonly TaskDto[] }) {
  return (
    <FilterPhoneSheet
      groups={useTaskFilterGroups(tasks)}
      onClear={clearTaskFilters}
      triggerSlot="task-filter-phone"
      sheetSlot="task-filter-sheet"
      sheetTitle="Filter tasks"
    />
  );
}
