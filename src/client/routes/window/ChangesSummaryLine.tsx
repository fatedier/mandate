import { useChangesSummary } from "./changes/useChangesSummary";
import { usePlanStamp } from "./changes/use-plan-stamp";

/** One line under the Summary: how much the worker has changed, as a link to
 *  the Changes tab. Absent when there is nothing to say — no data, or nothing
 *  changed — never an empty container. */
export function ChangesSummaryLine({ workerId, onOpenChanges }: { workerId: string; onOpenChanges: () => void }) {
  const { summary } = useChangesSummary(workerId, usePlanStamp(workerId));
  if (!summary || summary.files === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2.5">
        <span className="label-micro shrink-0 text-chrome">Changes</span>
        <span aria-hidden className="h-px flex-1 bg-border-soft" />
      </div>
      {/* Literal spaces between the parts, not a flex `gap-*`: the line is
          read as one string (textContent, screen readers, copy) and a gap
          contributes no character. Not `flex` either — a flex container drops
          whitespace-only text nodes, so the spaces would vanish on screen.
          Inline text renders them and sits the mono and sans runs on one
          baseline. */}
      <button
        type="button"
        data-slot="changes-summary"
        onClick={onOpenChanges}
        className="w-fit text-left text-xs text-muted-foreground transition-colors hover:text-foreground pointer-coarse:min-h-11"
      >
        <span className="font-mono text-diff-add-fg">+{summary.additions}</span>{" "}
        <span className="font-mono text-diff-del-fg">−{summary.deletions}</span>{" "}
        <span>· {summary.files} {summary.files === 1 ? "file" : "files"} · uncommitted</span>
      </button>
    </section>
  );
}
