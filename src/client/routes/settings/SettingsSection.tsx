import type { ReactNode } from "react";
import { Fold } from "@/components/Fold";
import { Check, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { footerHasSomethingToSay, type SectionFooterState } from "./settings-config";

/**
 * The save-unit shell, on the list language every other page speaks: a 32px
 * header line (title · description as meta · restart pill · trailing slot)
 * over ONE bg-panel hairline panel that holds the body, and a footer row that
 * only exists while its SectionFooterState has something to say. Read-only
 * sections omit `footer` and never grow one. A dirty panel borrows the
 * attention frame — a frame means "wants you", and an unsaved group does.
 *
 * `rows` switches the body to hairline-divided SettingRows and is how nearly
 * every pane renders now. A group of rows costs one panel for N settings.
 *
 * With `collapse`, the header line becomes a toggle button (rotating caret)
 * and the panel only renders while open; the footer keeps its own visibility
 * rules so dirty/error/saved signals survive collapsing. A group with nothing
 * to show renders the header line alone — an off override switch needs no
 * panel. A `summary` says in the row what the group holds: it joins the
 * toggle, after a title column of one width so the summaries line up, and
 * takes the line under the title on a phone.
 */
export function SettingsSection({
  title,
  titleMeta,
  description,
  headerSlot,
  restartPill,
  collapse,
  summary,
  rows,
  anchor,
  footer,
  children
}: {
  title: string;
  titleMeta?: ReactNode; // inline adornment right after the title (e.g. a type chip)
  description?: string;
  headerSlot?: ReactNode; // e.g. a Switch on override sections
  restartPill?: boolean; // renders the "restart on change" pill
  collapse?: { open: boolean; onToggle: () => void }; // collapsible group header
  summary?: ReactNode; // collapse only: what the group holds, in its row
  rows?: boolean; // body is divided SettingRows that pad themselves
  /** Search target for settings that live in the header (a group-level switch). */
  anchor?: string;
  footer?: SectionFooterState; // omit for read-only sections (no footer ever)
  children?: ReactNode;
}) {
  const showFooter = footer !== undefined && footerHasSomethingToSay(footer);
  const open = !collapse || collapse.open;
  const showPanel = (open && !!children) || showFooter;

  const headerParts = (
    <>
      {titleMeta}
      {description ? (
        // On a phone the description goes last, on a line of its own under
        // the title, and wraps there: cut to one line it lost the half that
        // mattered ("Currently follows the default route.").
        <span data-slot="section-meta" className="min-w-0 truncate text-2xs text-faint max-sm:order-last max-sm:basis-full max-sm:whitespace-normal" title={description}>
          {description}
        </span>
      ) : null}
      {restartPill ? (
        <span className="shrink-0 rounded-full border border-status-review/35 px-2 text-2xs font-semibold text-status-review">
          restart on change
        </span>
      ) : null}
      {/* A row with a summary: its toggle already takes the free width. */}
      {collapse && summary !== undefined ? null : <span className="flex-1" />}
      {headerSlot !== undefined ? <div className="flex shrink-0 items-center">{headerSlot}</div> : null}
    </>
  );

  // A collapsible group is a list item, not a section: its header is a 44px
  // row INSIDE the panel (the providers list reads as rows that open in
  // place), so the panel always exists and the caret row is what you click.
  // A search lands on the row, not the section: the flash tints the
  // background of what it lands on, and the panel's fill covers the section's.
  const collapseRow = collapse ? (
    <div id={anchor ? `setting-${anchor}` : undefined} data-slot="section-header" className="flex min-h-11 scroll-mt-4 items-center gap-2 px-3.5 transition-colors hover:bg-sel">
      {/* A heading element is not valid inside a button; keep the same look. */}
      <button
        type="button"
        // On a touch screen, the whole height of the 44px row, and at least
        // 44px wide (a provider can be named "x").
        className={cn(
          "flex min-w-0 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-w-11 pointer-coarse:self-stretch",
          summary !== undefined && "flex-1 py-1.5 max-sm:flex-wrap max-sm:gap-y-1"
        )}
        aria-expanded={collapse.open}
        onClick={collapse.onToggle}
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-chrome transition-transform",
            collapse.open && "rotate-90"
          )}
        />
        <span data-slot="section-title" className={cn("text-xs font-semibold text-foreground", summary !== undefined && "shrink-0 sm:w-56")}>{title}</span>
        {summary !== undefined ? (
          <span data-slot="section-summary" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 max-sm:basis-full max-sm:pl-5.5">
            {summary}
          </span>
        ) : null}
      </button>
      {headerParts}
    </div>
  ) : null;

  return (
    <section
      id={anchor && !collapse ? `setting-${anchor}` : undefined}
      data-slot="settings-section"
      className="scroll-mt-4 flex min-w-0 flex-col gap-1.5"
    >
      {!collapse ? (
        <div data-slot="section-header" className="flex h-8 items-center gap-2 max-sm:h-auto max-sm:min-h-8 max-sm:flex-wrap max-sm:gap-y-0.5 max-sm:py-1.5">
          <h3 data-slot="section-title" className="text-xs font-semibold text-foreground">{title}</h3>
          {headerParts}
        </div>
      ) : null}
      {collapse || showPanel ? (
        <div
          data-slot="section-panel"
          className={cn(
            "overflow-hidden rounded-lg border border-border-soft bg-panel transition-colors",
            collapse?.open && !footer?.dirty && "border-border",
            footer?.dirty && "border-status-review/45"
          )}
        >
          {collapseRow}
          {children ? (
            <Fold open={open}>
              {rows ? (
                <div className={cn("divide-y divide-border-soft", collapse && "border-t border-border-soft")}>{children}</div>
              ) : (
                <div className={cn("flex flex-col gap-3 px-3.5 py-3", collapse && "border-t border-border-soft")}>{children}</div>
              )}
            </Fold>
          ) : null}
          {showFooter && footer ? (
            <SectionFooterBar footer={footer} className={cn(open && children && "border-t border-border-soft")} />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** A save unit's footer row: its error or "Unsaved changes", the just-saved
 *  tick, and Save. */
export function SectionFooterBar({ footer, className }: { footer: SectionFooterState; className?: string }) {
  return (
    <div
      className={cn(
        // 45px on a touch screen: the panel clips, and Save's 44px
        // touch area sits at its bottom.
        "flex min-h-10 items-center gap-3 px-3.5 py-1.5 pointer-coarse:min-h-[45px]",
        footer.dirty && !footer.error && "bg-status-review/[0.04]",
        className
      )}
    >
      {footer.error ? (
        // Save, beside it, is the way to try again.
        <InlineError detail={footer.error.detail} className="min-w-0">{footer.error.message}</InlineError>
      ) : footer.dirty ? (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          {/* Styled dot rather than a ● glyph: the character's size and
              baseline are font-dependent, so it can't be optically centred
              against the label. Matches the StatusDot idiom. */}
          <span aria-hidden className="block h-1.5 w-1.5 shrink-0 rounded-full bg-status-review" />
          Unsaved changes
        </span>
      ) : null}
      <div className="flex-1" />
      {footer.justSaved ? (
        <span className="inline-flex items-center gap-1 text-xs text-live">
          <Check className="size-3.5 shrink-0" aria-hidden />
          Saved
        </span>
      ) : null}
      {footer.onDiscard && footer.dirty ? (
        <Button variant="ghost" size="xs" disabled={footer.saving} onClick={footer.onDiscard}>
          Discard
        </Button>
      ) : null}
      <Button size="xs" disabled={footer.saving || footer.disabled} onClick={footer.onSave}>
        {footer.saving ? "Saving…" : (footer.saveLabel ?? "Save")}
      </Button>
    </div>
  );
}
