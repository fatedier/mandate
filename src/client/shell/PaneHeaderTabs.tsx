import { useScrollEdges } from "@/hooks/useScrollEdges";
import { cn } from "@/lib/utils";

export interface PaneHeaderTabItem<T extends string = string> {
  id: T;
  label: string;
  count?: number | string;
}

/** Single-band header title + underline tab switcher rendered inside
 *  `<PaneHeaderTitle>` on desktop, matching `DeskHeaderTabs` so tabbed pages
 *  do not stack a second tab strip underneath the 52px pane header. */
export function PaneHeaderTabs<T extends string>({
  title,
  items,
  value,
  onChange,
  "aria-label": ariaLabel,
  idPrefix,
  role = "tablist"
}: {
  title: string;
  items: ReadonlyArray<PaneHeaderTabItem<T>>;
  value: T;
  onChange: (next: T) => void;
  "aria-label": string;
  idPrefix?: string;
  role?: "tablist" | "nav";
}) {
  const { ref, more, onFocus } = useScrollEdges<HTMLElement>(value);
  const edges = more === "none" ? undefined : more;
  const tabClass = (active: boolean) => cn(
    "relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-sm px-2 text-xs whitespace-nowrap transition-colors @md:px-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:min-w-9",
    active
      ? "font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground"
      : "font-[450] text-chrome hover:text-foreground"
  );
  const countNode = (count: number | string | undefined) => (
    count === undefined ? null : (
      <span data-slot="tab-count" className="num text-2xs text-faint">
        {count}
      </span>
    )
  );

  return (
    <div data-slot="pane-header-tabs" className="flex min-w-0 max-w-full items-center gap-2 @md:gap-3">
      <h1 className="sr-only">{title}</h1>
      <span aria-hidden className="shrink-0 text-sm font-semibold text-foreground">
        {title}
      </span>
      <span aria-hidden className="h-3.5 w-px shrink-0 bg-border-soft" />
      {role === "nav" ? (
        <nav
          ref={ref}
          aria-label={ariaLabel}
          data-slot="page-tabs"
          data-more={edges}
          onFocus={onFocus}
          className="scroll-x-edges relative flex min-w-0 items-center gap-0.5 @md:gap-1"
        >
          {items.map((item) => {
            const active = item.id === value;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onChange(item.id)}
                className={tabClass(active)}
              >
                <span>{item.label}</span>
                {countNode(item.count)}
              </button>
            );
          })}
        </nav>
      ) : (
        <div
          ref={ref as React.RefObject<HTMLDivElement | null>}
          role="tablist"
          aria-label={ariaLabel}
          data-slot="page-tabs"
          data-more={edges}
          onFocus={onFocus}
          className="scroll-x-edges relative flex min-w-0 items-center gap-0.5 @md:gap-1"
        >
          {items.map((item) => {
            const active = item.id === value;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                id={idPrefix ? `${idPrefix}-tab-${item.id}` : undefined}
                aria-controls={idPrefix && active ? `${idPrefix}-panel-${item.id}` : undefined}
                onClick={() => onChange(item.id)}
                className={tabClass(active)}
              >
                <span>{item.label}</span>
                {countNode(item.count)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
