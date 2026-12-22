import { useScrollEdges } from "@/hooks/useScrollEdges";
import { cn } from "@/lib/utils";
import { PRESETS, type PresetId } from "../ledger-copy";

/** The log's presets in a compact segmented strip; they combine with the
 *  filters from `+ Filter`. On narrow viewports the strip scrolls sideways. */
export function LogPresets({
  selected,
  onSelect
}: {
  selected: PresetId;
  onSelect: (preset: PresetId) => void;
}) {
  const { ref, more, onFocus } = useScrollEdges<HTMLDivElement>(selected);
  return (
    <div
      ref={ref}
      role="group"
      aria-label="Show"
      data-more={more}
      onFocus={onFocus}
      className="scroll-x-edges relative inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-border-soft bg-background/70 p-0.5 pointer-coarse:gap-1"
    >
      {PRESETS.map((preset) => {
        const active = preset.id === selected;
        return (
          <button
            key={preset.id}
            type="button"
            data-log-preset
            aria-pressed={active}
            onClick={() => onSelect(preset.id)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center justify-center rounded-md border px-2.5 text-2xs font-medium whitespace-nowrap transition-colors pointer-coarse:min-h-10 pointer-coarse:px-3",
              active
                ? preset.id === "expired"
                  ? "border-amber/35 bg-amber/10 text-amber shadow-2xs"
                  : "border-border-soft bg-panel text-foreground shadow-2xs"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {preset.label}
          </button>
        );
      })}
    </div>
  );
}
