import { cn } from "@/lib/utils";
import {
  resolveModelKindFilter,
  type ModelKindCounts,
  type ModelKindFilter
} from "./model-kind-filter";

const FILTER_OPTIONS: ReadonlyArray<{ value: ModelKindFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "chat", label: "Chat" },
  { value: "decision", label: "Decision" },
  { value: "embedding", label: "Embedding" }
];

/**
 * Compact on-demand model-kind filter row. Renders nothing when a provider's
 * list contains only chat models so chat-only providers stay visually unchanged.
 */
export function ModelKindFilterBar({
  counts,
  value,
  onChange,
  className
}: {
  counts: ModelKindCounts;
  value: ModelKindFilter;
  onChange: (next: ModelKindFilter) => void;
  className?: string;
}) {
  if (counts.decision === 0 && counts.embedding === 0) return null;
  const active = resolveModelKindFilter(value, counts);
  return (
    <div
      data-slot="model-kind-filter"
      role="group"
      aria-label="Filter models by kind"
      className={cn("flex flex-wrap items-center gap-1.5", className)}
    >
      {FILTER_OPTIONS.filter((opt) => opt.value === "all" || counts[opt.value] > 0).map((opt) => {
        const selected = active === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={selected}
            data-kind-filter={opt.value}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors pointer-coarse:min-h-8",
              selected
                ? "border-status-review/60 bg-status-review/10 text-status-review"
                : "border-border-soft text-chrome hover:bg-sel hover:text-foreground"
            )}
            onClick={() => onChange(opt.value)}
          >
            <span>{opt.label}</span>
            <span className="num opacity-75">{counts[opt.value]}</span>
          </button>
        );
      })}
    </div>
  );
}
