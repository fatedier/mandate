import type { ModelChoiceDto, ThreadModelDto } from "@shared/api-contracts";
import { REASONING_EFFORT_OPTIONS, type ReasoningEffort, type ServiceTier } from "@shared/settings";
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { effortLabel, runsAtParts, tierLabel } from "./thread-model";

/** A change of the thread's effort or tier; null: Default, its route's. */
export interface ThreadModelSettingsChange {
  reasoningEffort?: ReasoningEffort | null;
  serviceTier?: ServiceTier | null;
}

/** The value Default has in the groups: neither an effort nor a tier. */
const ROUTE = "route";

const EFFORTS = REASONING_EFFORT_OPTIONS.filter((option) => option.value !== "provider-default");

const OPTION_CLASS = "h-7 min-w-0 rounded-sm border border-border-soft px-1 text-2xs pointer-coarse:h-11 data-[state=on]:border-status-review/70 data-[state=on]:bg-status-review/10";

/** The selected model's effort and tier, as its row's button names them:
 *  the parts the thread follows its route in are faint. */
export function RunsAt({ state }: { state: ThreadModelDto }) {
  return (
    <>
      {runsAtParts(state).map((part, index) => (
        <span key={index} className={part.own ? undefined : "text-faint"}>
          {index > 0 ? <span className="text-faint">{" · "}</span> : null}
          {part.text}
        </span>
      ))}
    </>
  );
}

/** The effort and tier the model the thread runs first runs at, under its
 *  row: Default is the route's, named beside each heading while it holds. A
 *  model whose API has no tier offers none. */
export function ThreadModelSettingsPanel({ state, onChange }: { state: ThreadModelDto; onChange: (change: ThreadModelSettingsChange) => void }) {
  const tiers = state.serviceTiers;
  return (
    <div
      data-slot="thread-model-settings-panel"
      // Its keys are its own: a menu around it would take letters for
      // typeahead and the arrows for its rows. Escape still closes it.
      onKeyDown={(event) => { if (event.key !== "Escape") event.stopPropagation(); }}
      className="mx-1 mt-0.5 mb-1 flex flex-col gap-2 rounded-md bg-panel p-2"
    >
      <div className="flex flex-col gap-1.5">
        <span className="flex items-center justify-between gap-2 text-2xs text-faint">
          <span>Reasoning effort</span>
          {state.reasoningEffort === null ? <span>Route: {effortLabel(state.routeReasoningEffort)}</span> : null}
        </span>
        <ToggleGroup
          type="single"
          spacing={1}
          aria-label="Reasoning effort"
          className="grid w-full grid-cols-4"
          value={state.reasoningEffort ?? ROUTE}
          onValueChange={(value) => { if (value) onChange({ reasoningEffort: value === ROUTE ? null : value as ReasoningEffort }); }}
        >
          <ToggleGroupItem value={ROUTE} className={OPTION_CLASS}>Default</ToggleGroupItem>
          {EFFORTS.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value} className={OPTION_CLASS}>{option.label}</ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {tiers.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <span className="flex items-center justify-between gap-2 text-2xs text-faint">
            <span>Service tier</span>
            {state.serviceTier === null ? <span>Route: {state.routeServiceTier ? tierLabel(state.routeServiceTier) : "none"}</span> : null}
          </span>
          <ToggleGroup
            type="single"
            spacing={1}
            aria-label="Service tier"
            className={tiers.length > 2 ? "grid w-full grid-cols-4" : "grid w-full grid-cols-3"}
            value={state.serviceTier ?? ROUTE}
            onValueChange={(value) => { if (value) onChange({ serviceTier: value === ROUTE ? null : value as ServiceTier }); }}
          >
            <ToggleGroupItem value={ROUTE} className={OPTION_CLASS}>Default</ToggleGroupItem>
            {tiers.map((tier) => (
              <ToggleGroupItem key={tier} value={tier} className={OPTION_CLASS}>{tierLabel(tier)}</ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      ) : null}
    </div>
  );
}

/** The effort and tier a model runs at, in the flyout beside its row, side
 *  by side: the thread's own (they go with it to whichever model it runs),
 *  else Default, the route's for that model, named beside it. A choice here
 *  picks the model too; the menu stays open for the other. */
export function ThreadModelSettingsMenu({ state, choice, onChange, keepOpen }: {
  state: ThreadModelDto;
  choice: ModelChoiceDto;
  onChange: (change: ThreadModelSettingsChange) => void;
  keepOpen: (event: Event) => void;
}) {
  const tier = state.serviceTier !== null && choice.serviceTiers.includes(state.serviceTier) ? state.serviceTier : ROUTE;
  const note = (text: string) => <span className="ml-auto pl-3 text-2xs whitespace-nowrap text-faint">{text}</span>;
  return (
    // Side by side where there is room, else the tier under the effort. A
    // separator runs on each column's left and top edge: the one at the
    // panel's edge is cut off, so it shows only between columns or rows.
    <div data-slot="thread-model-settings-menu" className="-m-1 flex flex-wrap overflow-hidden">
      <div className="min-w-48 flex-1 p-1">
        <DropdownMenuLabel>Reasoning effort</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={state.reasoningEffort ?? ROUTE}
          onValueChange={(value) => onChange({ reasoningEffort: value === ROUTE ? null : value as ReasoningEffort })}
        >
          <DropdownMenuRadioItem value={ROUTE} onSelect={keepOpen}>Default{note(`Route: ${effortLabel(choice.routeReasoningEffort)}`)}</DropdownMenuRadioItem>
          {EFFORTS.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} onSelect={keepOpen}>{option.label}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </div>
      {choice.serviceTiers.length > 0 ? (
        <div className="-mt-px -ml-px min-w-48 flex-1 border-t border-l border-border p-1">
          <DropdownMenuLabel>Service tier</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={tier}
            onValueChange={(value) => onChange({ serviceTier: value === ROUTE ? null : value as ServiceTier })}
          >
            <DropdownMenuRadioItem value={ROUTE} onSelect={keepOpen}>Default{note(`Route: ${choice.routeServiceTier ? tierLabel(choice.routeServiceTier) : "none"}`)}</DropdownMenuRadioItem>
            {choice.serviceTiers.map((value) => (
              <DropdownMenuRadioItem key={value} value={value} onSelect={keepOpen}>{tierLabel(value)}</DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </div>
      ) : null}
    </div>
  );
}
