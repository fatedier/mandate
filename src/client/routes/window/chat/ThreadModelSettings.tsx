import type { ThreadModelDto } from "@shared/api-contracts";
import { REASONING_EFFORT_OPTIONS, type ReasoningEffort, type ServiceTier } from "@shared/settings";
import { cn } from "@/lib/utils";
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

const OPTION_CLASS = "hit relative h-7 min-w-0 rounded-sm border border-border-soft px-1 text-2xs pointer-coarse:h-8 data-[state=on]:border-status-review/70 data-[state=on]:bg-status-review/10";

/** The selected model's effort and tier, as its toolbar button names them:
 *  the parts the thread follows its route in are faint. */
export function RunsAt({ state }: { state: ThreadModelDto }) {
  return (
    <>
      {runsAtParts(state).map((part, index) => (
        <span key={index} className={part.own ? "text-foreground" : "text-faint"}>
          {index > 0 ? <span className="text-faint">{" · "}</span> : null}
          {part.text}
        </span>
      ))}
    </>
  );
}

/** The effort and tier the model the thread runs first runs at: Default is the
 *  route's, named beside each heading while it holds. A model whose API has no
 *  tier offers none. */
export function ThreadModelSettingsPanel({
  state,
  onChange,
  compact = false,
  className
}: {
  state: ThreadModelDto;
  onChange: (change: ThreadModelSettingsChange) => void;
  compact?: boolean;
  className?: string;
}) {
  const tiers = state.serviceTiers;
  return (
    <div
      data-slot="thread-model-settings-panel"
      // Its keys are its own: a surrounding picker would take letters for
      // search and arrows for its rows. Escape still closes it.
      onKeyDown={(event) => { if (event.key !== "Escape") event.stopPropagation(); }}
      className={cn(
        "flex flex-col gap-2 rounded-md bg-sidebar p-2",
        compact && "rounded-none bg-sidebar/70 px-2.5 py-2",
        className
      )}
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
