import { Infinity as InfinityIcon } from "lucide-react";
import {
  FilterClearButton,
  FilterDesktopBar,
  FilterMenuChoices,
  FilterPhoneSheet,
  FilterSheetChoices,
  type FilterChoicesProps,
  type FilterGroupItem
} from "@/components/FilterParts";
import { FILTER_TRIGGER, FILTER_TRIGGER_ON, NO_VALUE } from "@/lib/filter-parts";
import { cn } from "@/lib/utils";
import { useThreadsListStore } from "@/store/threads-list";
import { labelChoices, projectChoices, type ListedThread, type ThreadsTab } from "./thread-list";

const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What a group's menu lists: the values the tab's threads carry, and any
 *  ticked one they do not (ticked on the other tab), so it can be unticked;
 *  then No label / No project, under Select all. */
function useThreadFilterGroups(threads: readonly ListedThread[], includeLongLivedGroup = false): FilterGroupItem[] {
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
  const groups: FilterGroupItem[] = [
    { slot: "thread-filter-label", label: "Label", count: filters.labels.length, menu: <FilterMenuChoices {...label} />, sheet: <FilterSheetChoices {...label} /> },
    { slot: "thread-filter-project", label: "Project", count: filters.projects.length, menu: <FilterMenuChoices {...project} />, sheet: <FilterSheetChoices {...project} /> }
  ];
  if (includeLongLivedGroup) {
    const longLivedOn = Boolean(filters.longLived);
    const lifecycle: FilterChoicesProps = {
      choices: [{ id: "long-lived", label: "Long-lived" }],
      ticked: () => longLivedOn,
      onToggle: () => store().toggleLongLived()
    };
    groups.unshift({
      slot: "thread-filter-long-lived",
      label: "Lifecycle",
      count: longLivedOn ? 1 : 0,
      menu: <FilterMenuChoices {...lifecycle} />,
      sheet: <FilterSheetChoices {...lifecycle} />
    });
  }
  return groups;
}

const clearThreadFilters = () => useThreadsListStore.getState().clearFilters();

/** Clear filters, as the bar, the sheet and the empty list say it. */
export function ClearThreadFilters({ className }: { className?: string }) {
  return <FilterClearButton onClear={clearThreadFilters} className={className} />;
}

/** The Threads page's filter bar on a desktop: Long-lived toggle (Active tab),
 *  Label and Project menus over what the tab's threads carry, and Clear filters
 *  while any is ticked. */
export function ThreadFilterBar({ threads, tab = "active" }: { threads: readonly ListedThread[]; tab?: ThreadsTab }) {
  const filters = useThreadsListStore((s) => s.filters);
  const longLivedOn = tab === "active" && Boolean(filters.longLived);
  const groups = useThreadFilterGroups(threads, false);
  const anyGroupActive = groups.some((group) => group.count > 0);
  return (
    <>
      {tab === "active" && (
        <button
          type="button"
          data-slot="thread-filter-long-lived"
          aria-pressed={longLivedOn}
          onClick={() => useThreadsListStore.getState().toggleLongLived()}
          className={cn(FILTER_TRIGGER, longLivedOn && FILTER_TRIGGER_ON)}
        >
          <InfinityIcon aria-hidden className="size-3.5" />
          Long-lived
        </button>
      )}
      <FilterDesktopBar groups={groups} onClear={clearThreadFilters} />
      {longLivedOn && !anyGroupActive && <ClearThreadFilters />}
    </>
  );
}

/** A phone's one Filter button, with how many are ticked; it opens the filter
 *  groups in a sheet. */
export function ThreadFilterPhone({ threads, tab = "active" }: { threads: readonly ListedThread[]; tab?: ThreadsTab }) {
  return (
    <FilterPhoneSheet
      groups={useThreadFilterGroups(threads, tab === "active")}
      onClear={clearThreadFilters}
      triggerSlot="thread-filter-phone"
      sheetSlot="thread-filter-sheet"
      sheetTitle="Filter threads"
      triggerClassName="hit relative"
    />
  );
}
