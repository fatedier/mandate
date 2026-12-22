import type { LearnedSkillReferencePatchDto, LearnedSkillVersionDto } from "@shared/api-contracts";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { formatRelativeTime } from "@/lib/format";
import { parseUnifiedDiff } from "@/lib/diff-parse";
import { cn } from "@/lib/utils";
import { DiffHunkView } from "@/routes/window/changes/DiffHunkView";
import { skillAuthor } from "./skill-copy";
import { useSkillRevision } from "./use-learned-skills";

/** A skill's revisions, newest first: number, who, when and why; the open
 *  one shows its change against the revision before, as a diff. */
export function SkillHistory({ skillId, versions, open, onOpen, agentLabel, refreshKey }: {
  skillId: string; versions: LearnedSkillVersionDto[]; open: number | null; onOpen: (revision: number) => void; agentLabel: string;
  /** The page's Refresh: the open change is read again with it. */
  refreshKey: number;
}) {
  return (
    <ol className="flex min-w-0 flex-col divide-y divide-border rounded-md border border-border">
      {versions.map((v) => {
        const isOpen = v.revision === open;
        return (
          <li key={v.revision} data-slot="skill-revision" data-open={isOpen ? "true" : undefined} className="min-w-0">
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => onOpen(v.revision)}
              className={cn("flex w-full min-w-0 flex-col gap-0.5 px-3 py-2 text-left hover:bg-sel focus-visible:-outline-offset-2 pointer-coarse:py-3", isOpen && "bg-sel")}
            >
              <span data-slot="revision-head" className="text-xs text-foreground">
                Revision {v.revision} · {skillAuthor(v, agentLabel)} · {formatRelativeTime(v.at)}
              </span>
              {v.reason && <span className="text-xs leading-relaxed text-muted-foreground">{v.reason}</span>}
            </button>
            {isOpen && <RevisionChange skillId={skillId} revision={v.revision} refreshKey={refreshKey} />}
          </li>
        );
      })}
    </ol>
  );
}

const REF_STATUS_LABEL: Record<LearnedSkillReferencePatchDto["status"], string> = {
  added: "Added",
  changed: "Changed",
  removed: "Removed"
};

function RevisionChange({ skillId, revision, refreshKey }: { skillId: string; revision: number; refreshKey: number }) {
  const { data, error, reload } = useSkillRevision(skillId, revision, refreshKey);
  if (error) return <div className="px-3 pb-3"><InlineError detail={error} onRetry={reload}>Couldn't load the change.</InlineError></div>;
  if (!data) return <LoadingLine className="px-3 pb-3" />;

  const refPatches = data.referencePatches ?? [];
  const hasRefPatches = refPatches.length > 0;
  const hasBodyDiff = data.patch === null || data.patch.trim().length > 0;

  if (!hasRefPatches) {
    return (
      // min-w-0: a long line scrolls inside the diff, never the page.
      <div data-slot="revision-diff" className="min-w-0 border-t border-border">
        {data.patch !== null ? (
          <DiffHunkView hunks={parseUnifiedDiff(data.patch)} unified />
        ) : (
          <pre className="scrollbar-drag overflow-x-auto px-3 py-2 font-mono text-xs leading-5">{data.body}</pre>
        )}
      </div>
    );
  }

  return (
    <div data-slot="revision-diff" className="flex min-w-0 flex-col divide-y divide-border border-t border-border">
      {(hasBodyDiff || data.against === null) && (
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2 border-b border-border bg-sel/40 px-3 py-1 font-mono text-2xs text-chrome">
            <span>SKILL.md</span>
          </div>
          {data.patch !== null ? (
            <DiffHunkView hunks={parseUnifiedDiff(data.patch)} unified />
          ) : (
            <pre className="scrollbar-drag overflow-x-auto px-3 py-2 font-mono text-xs leading-5">{data.body}</pre>
          )}
        </div>
      )}
      {refPatches.map((ref) => (
        <div key={ref.path} data-slot="revision-ref-diff" className="min-w-0">
          <div className="flex min-w-0 items-baseline justify-between gap-2 border-b border-border bg-sel/40 px-3 py-1 text-2xs">
            <span className="min-w-0 truncate font-mono text-foreground">references/{ref.path}</span>
            <span className="shrink-0 rounded-sm bg-sel px-1.5 text-chrome">{REF_STATUS_LABEL[ref.status]}</span>
          </div>
          {ref.status === "changed" && ref.patch !== null ? (
            <DiffHunkView hunks={parseUnifiedDiff(ref.patch)} unified />
          ) : (
            <pre className={cn("scrollbar-drag overflow-x-auto px-3 py-2 font-mono text-xs leading-5", ref.status === "removed" && "text-muted-foreground")}>{ref.content}</pre>
          )}
        </div>
      ))}
    </div>
  );
}
