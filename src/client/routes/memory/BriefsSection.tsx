import { useState } from "react";
import { Fold } from "@/components/Fold";
import { NavButton } from "@/components/NavButton";
import { ChevronRight } from "lucide-react";
import type { MemoryBriefDto, MemoryStatsResponse } from "@shared/api-contracts";
import { Section, SectionRow } from "@/components/Section";
import { MarkdownView } from "@/components/MarkdownView";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { browseHref } from "./memory-filters";

const USER_KEY = "user";
const INITIAL_VISIBLE_BRIEFS = 6;

/**
 * The briefs: what every agent reads when a conversation starts — the user's,
 * then each project's. A row opens to the whole brief; none starts open.
 */
export function BriefsSection({
  briefs,
  stats
}: {
  briefs: MemoryBriefDto[];
  stats: MemoryStatsResponse;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const hasMore = briefs.length > INITIAL_VISIBLE_BRIEFS;
  const visible = hasMore && !expanded ? briefs.slice(0, INITIAL_VISIBLE_BRIEFS) : briefs;
  return (
    <Section title="Briefs" meta="Read at conversation start">
      {briefs.length === 0 ? (
        <SectionRow>
          <span className="text-2xs text-faint">No briefs yet.</span>
        </SectionRow>
      ) : (
        <>
          {visible.map((brief) => {
            const key = brief.projectId ?? USER_KEY;
            return (
              <BriefRow
                key={key}
                brief={brief}
                count={memoryCount(brief, stats)}
                open={open === key}
                onToggle={() => setOpen((prev) => (prev === key ? null : key))}
              />
            );
          })}
          {hasMore && (
            <SectionRow className="p-0">
              <button
                type="button"
                data-slot="briefs-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="flex min-h-10 w-full items-center justify-center self-stretch px-3.5 py-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-11"
              >
                {expanded ? "Show fewer briefs" : `Show all ${briefs.length} briefs`}
              </button>
            </SectionRow>
          )}
        </>
      )}
    </Section>
  );
}

function memoryCount(brief: MemoryBriefDto, stats: MemoryStatsResponse): number {
  if (brief.scope === "user") return stats.byScope.user;
  return stats.byProject.find((project) => project.projectId === brief.projectId)?.count ?? 0;
}

function formatBriefSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function BriefRow({
  brief,
  count,
  open,
  onToggle
}: {
  brief: MemoryBriefDto;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  const title = brief.content.split("\n")[0];
  const name = brief.scope === "user" ? "You" : brief.projectName ?? brief.projectId ?? "project";
  const pct = brief.byteLimit > 0 ? Math.min(100, Math.round((brief.bytes / brief.byteLimit) * 100)) : 0;
  return (
    <div data-slot="brief" className="border-t border-border-soft first:border-t-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-13 w-full items-start gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-sel @max-[34rem]:flex-wrap @max-[34rem]:gap-y-0.5"
      >
        <span
          title={name}
          className="w-[96px] shrink-0 truncate pt-px text-xs font-semibold @max-[34rem]:w-auto @max-[34rem]:max-w-full @max-[34rem]:basis-full"
        >
          {name}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {/* Open, the body starts with this line: it is shown once. */}
          {!open && <span className="truncate text-xs leading-normal text-foreground">{title}</span>}
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-chrome">
            {/* The name beside it says whose brief it is ("You", a project's
                name); a "your memories" or "project" here said it again. */}
            <span>{count} {count === 1 ? "memory" : "memories"} · built {formatRelativeTime(brief.builtAt)}</span>
            {brief.stale && (
              <span
                data-slot="brief-stale"
                className="inline-flex items-center rounded-full border border-amber/30 bg-amber/10 px-2 py-px text-[10.5px] font-medium text-amber"
              >
                changes waiting for the next dream
              </span>
            )}
          </span>
        </span>
        <ChevronRight
          aria-hidden
          className={cn("mt-0.5 size-3.5 shrink-0 text-chrome transition-transform", open && "rotate-90")}
        />
      </button>
      <Fold open={open} className="px-3.5 pb-3.5 @min-[34rem]:pl-[122px]">
          <div data-slot="brief-body" className="rounded-sm border border-border-soft bg-background px-3 py-2.5 text-xs">
            {/* The whole brief, as agents read it: its first line too. */}
            <MarkdownView text={brief.content} small />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-2 text-2xs text-chrome">
            <span
              data-slot="brief-capacity"
              title={`${brief.bytes.toLocaleString()} of ${brief.byteLimit.toLocaleString()} bytes`}
              className="num inline-flex items-center gap-2"
            >
              <span aria-hidden className="inline-block h-1 w-14 overflow-hidden rounded-full bg-sel">
                <span style={{ width: `${pct}%` }} className="block h-full rounded-full bg-primary/70" />
              </span>
              <span>
                {formatBriefSize(brief.bytes)} / {formatBriefSize(brief.byteLimit)} ({pct}%)
              </span>
            </span>
            <span aria-hidden>·</span>
            <NavButton
              to={brief.scope === "user" ? browseHref({ scope: "user" }) : browseHref({ projectId: brief.projectId ?? "" })}
              className="hit relative font-medium underline underline-offset-[3px] hover:text-foreground"
            >
              See its {count} {count === 1 ? "memory" : "memories"}
            </NavButton>
          </div>
      </Fold>
    </div>
  );
}
