import {
  FilterClearButton,
  FilterDesktopBar,
  FilterMenuChoices,
  FilterPhoneSheet,
  FilterSheetChoices,
  type FilterChoicesProps,
  type FilterGroupItem
} from "@/components/FilterParts";
import { NO_VALUE } from "@/lib/filter-parts";
import { useThreadsListStore } from "@/store/threads-list";
import { labelChoices, projectChoices, type ListedThread } from "./thread-list";

const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What a group's menu lists: the values the tab's threads carry, and any
 *  ticked one they do not (ticked on the other tab), so it can be unticked;
 *  then No label / No project, under Select all. */
function useThreadFilterGroups(threads: readonly ListedThread[]): FilterGroupItem[] {
  const filters = useThreadsListStore((s) => s.filters);
  const store = useThreadsListStore.getState;
  const carried = { labels: labelChoices(threads), projects: projectChoices(threads) };
  const names = (list: string[], none: string) => [
    ...list.filter((name) => name !== NO_VALUE).sort((a, b) => a.localeCompare(b)).map((name) => ({ id: name, label: name })),
    { id: NO_VALUE, label: none }
  ];
  const label: FilterChoicesProps = {
    choices: names([...carried.labels, ...filters.labels.filter((ticked) => !carried.labels.some((name) => sameLabel(name, ticked)))], "No label"),
    ticked: (name) => filters.labels.some((ticked) => sameLabel(ticked, name)),
    onToggle: (name) => store().toggleLabel(name),
    onTickOnly: (list) => store().setLabels(list)
  };
  const project: FilterChoicesProps = {
    choices: names([...carried.projects, ...filters.projects.filter((ticked) => !carried.projects.includes(ticked))], "No project"),
    ticked: (name) => filters.projects.includes(name),
    onToggle: (name) => store().toggleProject(name),
    onTickOnly: (list) => store().setProjects(list)
  };
  return [
    { slot: "thread-filter-label", label: "Label", count: filters.labels.length, menu: <FilterMenuChoices {...label} />, sheet: <FilterSheetChoices {...label} /> },
    { slot: "thread-filter-project", label: "Project", count: filters.projects.length, menu: <FilterMenuChoices {...project} />, sheet: <FilterSheetChoices {...project} /> }
  ];
}

const clearThreadFilters = () => useThreadsListStore.getState().clearFilters();

/** Clear filters, as the bar, the sheet and the empty list say it. */
export function ClearThreadFilters({ className }: { className?: string }) {
  return <FilterClearButton onClear={clearThreadFilters} className={className} />;
}

/** The Threads page's filter bar on a desktop: Label and Project, each a
 *  menu of checkboxes over what the tab's threads carry; Clear filters
 *  while any is ticked. */
export function ThreadFilterBar({ threads }: { threads: readonly ListedThread[] }) {
  return <FilterDesktopBar groups={useThreadFilterGroups(threads)} onClear={clearThreadFilters} />;
}

/** A phone's one Filter button, with how many are ticked; it opens the same
 *  two groups in a sheet. */
export function ThreadFilterPhone({ threads }: { threads: readonly ListedThread[] }) {
  return (
    <FilterPhoneSheet
      groups={useThreadFilterGroups(threads)}
      onClear={clearThreadFilters}
      triggerSlot="thread-filter-phone"
      sheetSlot="thread-filter-sheet"
      sheetTitle="Filter threads"
      triggerClassName="hit relative"
    />
  );
}
