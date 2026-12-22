import { Fragment, useState, type ReactNode } from "react";
import { Check, ChevronDown, Minus, SlidersHorizontal } from "lucide-react";
import { BottomSheet, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FILTER_CLEAR, FILTER_TRIGGER, FILTER_TRIGGER_ON, filterCount, selectAll } from "@/lib/filter-parts";
import { cn } from "@/lib/utils";

/** The components a list's filters are made of, shared by the pages that
 *  have them (Tasks, Threads): a filter's choices in its desktop menu or
 *  under its heading in a phone's sheet. Their classes and the count's
 *  words: lib/filter-parts.ts. */

/** One choice of a filter: what it keeps, and what it shows. */
export interface FilterChoice<T extends string = string> {
  id: T;
  label: ReactNode;
}

/** A filter's choices and what of them is ticked. */
export interface FilterChoicesProps<T extends string = string> {
  choices: readonly FilterChoice<T>[];
  ticked(id: T): boolean;
  onToggle(id: T): void;
  /** Ticks exactly these. Given, the choices are headed by Select all when
   *  there are two or more. */
  onTickOnly?(ids: T[]): void;
}

const SELECT_ALL = "Select all";

/** Select all for these choices, or null when they have none. */
function selectAllOf<T extends string>({ choices, ticked, onTickOnly }: FilterChoicesProps<T>) {
  const all = onTickOnly ? selectAll(choices.map((c) => c.id), ticked) : null;
  return all && onTickOnly ? { checked: all.checked, press: () => onTickOnly(all.next) } : null;
}

// A tick keeps the menu open, so several are one go.
const keepOpen = (event: Event) => { event.preventDefault(); };

/** A filter's choices in its desktop menu, a checkbox each. */
export function FilterMenuChoices<T extends string>(props: FilterChoicesProps<T>) {
  const all = selectAllOf(props);
  return (
    <>
      {all && (
        <>
          <DropdownMenuCheckboxItem checked={all.checked} onSelect={keepOpen} onCheckedChange={all.press}>{SELECT_ALL}</DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
        </>
      )}
      {props.choices.map((choice) => (
        <DropdownMenuCheckboxItem key={choice.id} checked={props.ticked(choice.id)} onSelect={keepOpen} onCheckedChange={() => props.onToggle(choice.id)}>
          {choice.label}
        </DropdownMenuCheckboxItem>
      ))}
    </>
  );
}

/** A filter's choices in a phone's sheet, under its group's heading. */
export function FilterSheetChoices<T extends string>(props: FilterChoicesProps<T>) {
  const all = selectAllOf(props);
  return (
    <>
      {all && <FilterSheetOption checked={all.checked} onToggle={all.press}>{SELECT_ALL}</FilterSheetOption>}
      {props.choices.map((choice) => (
        <FilterSheetOption key={choice.id} checked={props.ticked(choice.id)} onToggle={() => props.onToggle(choice.id)}>{choice.label}</FilterSheetOption>
      ))}
    </>
  );
}

/** A group's heading in a phone's filter sheet. */
export function FilterSheetGroup({ first = false, children }: { first?: boolean; children: ReactNode }) {
  return <p data-slot="filter-group" className={cn("px-3 text-xs font-medium text-faint", first ? "pt-1" : "pt-2")}>{children}</p>;
}

/** A resolved filter group ready for either the desktop bar or phone sheet. */
export interface FilterGroupItem {
  slot: string;
  label: string;
  count: number;
  menuClassName?: string;
  menu: ReactNode;
  sheet: ReactNode;
}

/** Shared "Clear filters" action used in bars, sheets, and empty states. */
export function FilterClearButton({ onClear, className }: { onClear: () => void; className?: string }) {
  return (
    <button type="button" className={cn(FILTER_CLEAR, className)} onClick={onClear}>
      Clear filters
    </button>
  );
}

/** Desktop filter dropdown bar for one or more groups, plus Clear filters when any is active. */
export function FilterDesktopBar({ groups, onClear }: {
  groups: readonly FilterGroupItem[];
  onClear: () => void;
}) {
  const active = groups.some((group) => group.count > 0);
  return (
    <>
      {groups.map((group) => (
        <DropdownMenu key={group.slot}>
          <DropdownMenuTrigger asChild>
            <button type="button" data-slot={group.slot} className={cn(FILTER_TRIGGER, group.count > 0 && FILTER_TRIGGER_ON)}>
              {filterCount(group.label, group.count)}<ChevronDown aria-hidden className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={group.menuClassName ?? "max-h-80 min-w-44 overflow-y-auto"}>
            {group.menu}
          </DropdownMenuContent>
        </DropdownMenu>
      ))}
      {active && <FilterClearButton onClear={onClear} />}
    </>
  );
}

/** Phone filter trigger + sheet rendering all filter groups under headings. */
export function FilterPhoneSheet({ groups, onClear, triggerSlot, sheetSlot, sheetTitle, triggerClassName }: {
  groups: readonly FilterGroupItem[];
  onClear: () => void;
  triggerSlot: string;
  sheetSlot: string;
  sheetTitle: string;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  return (
    <>
      <button
        type="button"
        data-slot={triggerSlot}
        onClick={() => setOpen(true)}
        className={cn(FILTER_TRIGGER, "h-9 px-3", triggerClassName, total > 0 && FILTER_TRIGGER_ON)}
      >
        <SlidersHorizontal aria-hidden className="size-3.5" />{filterCount("Filter", total)}
      </button>
      <BottomSheet
        open={open}
        onOpenChange={setOpen}
        slot={sheetSlot}
        bodyClassName="flex flex-col gap-1 px-2 pb-4"
        header={<div className="flex h-8 items-center px-4"><BottomSheetTitle className="text-sm font-semibold">{sheetTitle}</BottomSheetTitle></div>}
      >
        {groups.map((group, index) => (
          <Fragment key={group.slot}>
            <FilterSheetGroup first={index === 0}>{group.label}</FilterSheetGroup>
            {group.sheet}
          </Fragment>
        ))}
        {total > 0 && <FilterClearButton onClear={onClear} className="mx-3 mt-2 self-start py-2" />}
      </BottomSheet>
    </>
  );
}

/** One choice in a phone's filter sheet: a row to tick. */
function FilterSheetOption({ checked, onToggle, children }: { checked: boolean | "indeterminate"; onToggle(): void; children: ReactNode }) {
  const on = checked !== false;
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked === "indeterminate" ? "mixed" : checked}
      onClick={onToggle}
      className="flex min-h-11 items-center gap-3 rounded-md px-3 py-2 text-left text-sm text-foreground hover:bg-sel"
    >
      <span aria-hidden className={cn("flex size-4 shrink-0 items-center justify-center rounded-xs border", on ? "border-status-review bg-status-review text-white" : "border-border")}>
        {checked === "indeterminate" ? <Minus className="size-3" /> : checked && <Check className="size-3" />}
      </span>
      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{children}</span>
    </button>
  );
}
