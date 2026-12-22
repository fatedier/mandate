import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import type { LearnedSkillDto, LearnedSkillVersionDto } from "@shared/api-contracts";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/CopyButton";
import { MarkdownView } from "@/components/MarkdownView";
import { PillTabs } from "@/components/PillTabs";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { SkillHistory } from "./SkillHistory";
import { skillAuthor, skillWhere } from "./skill-copy";
import { useLearnedSkill } from "./use-learned-skills";

type Tab = "skill" | "references" | "history";

/** One skill: its structured facts, its text (Skill), its on-demand reference
 *  files (References, when any exist), and its revisions (History). The
 *  address says which: a revision opens History at that revision, `ref` opens
 *  References at that file, neither opens Skill. */
export function SkillDetail({ id, revision, refPath = null, refreshKey, onRevision, onRef, onBack, embedded = false }: {
  id: string;
  revision: number | null;
  refPath?: string | null;
  refreshKey: number;
  onRevision: (revision: number | null) => void;
  onRef?: (path: string | null) => void;
  onBack?: () => void;
  /** True when rendered inside the desktop master-detail workbench (no back button). */
  embedded?: boolean;
}) {
  // A link to a revision newer than the history read (a notice of a change
  // made since) reads the skill again, once for that revision.
  const asked = useRef<number | null>(null);
  const [again, setAgain] = useState(0);
  const { data, error, reload } = useLearnedSkill(id, refreshKey + again);
  useEffect(() => {
    if (revision === null || !data || data.versions.some((v) => v.revision === revision) || revision <= data.skill.revision || asked.current === revision) return;
    asked.current = revision;
    const timer = window.setTimeout(() => setAgain((n) => n + 1), 0);
    return () => window.clearTimeout(timer);
  }, [revision, data]);
  const hasReferences = (data?.skill.references.length ?? 0) > 0;
  const tab: Tab = revision !== null ? "history" : (refPath !== null && hasReferences ? "references" : "skill");
  const selectRef = (path: string | null) => onRef?.(path);
  const setTab = (next: Tab) => {
    if (next === "skill") onRevision(null);
    else if (next === "references") selectRef(data?.skill.references[0]?.path ?? null);
    else onRevision(data?.versions[0]?.revision ?? null);
  };
  const agentLabel = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  return (
    <div data-slot="skill-detail" className={cn("@container flex min-w-0 flex-1 flex-col", embedded ? "min-h-0 bg-background" : "gap-3")}>
      {!embedded && onBack && (
        <div>
          <Button variant="ghost" size="xs" onClick={onBack} className="-ml-2 text-chrome">
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
            Skills
          </Button>
        </div>
      )}
      {error ? (
        <div className={cn(embedded && "p-4")}>
          <InlineError detail={error} onRetry={reload}>Couldn't load the skill.</InlineError>
        </div>
      ) : !data ? (
        <div className={cn(embedded && "p-4")}>
          <LoadingLine />
        </div>
      ) : (
        <Loaded
          skill={data.skill}
          versions={data.versions}
          tab={tab}
          setTab={setTab}
          revision={revision}
          refPath={refPath}
          onRevision={onRevision}
          onRef={selectRef}
          agentLabel={agentLabel}
          refreshKey={refreshKey}
          embedded={embedded}
        />
      )}
    </div>
  );
}

function Loaded({ skill, versions, tab, setTab, revision, refPath, onRevision, onRef, agentLabel, refreshKey, embedded }: {
  skill: LearnedSkillDto;
  versions: LearnedSkillVersionDto[];
  tab: Tab;
  setTab: (tab: Tab) => void;
  revision: number | null;
  refPath: string | null;
  onRevision: (revision: number) => void;
  onRef: (path: string) => void;
  agentLabel: string;
  refreshKey: number;
  embedded: boolean;
}) {
  const tabs = useMemo(() => [
    { id: "skill" as const, label: "Skill" },
    ...(skill.references.length > 0 ? [{ id: "references" as const, label: `References · ${skill.references.length}` }] : []),
    { id: "history" as const, label: `History · ${versions.length}` }
  ], [skill.references.length, versions.length]);

  const activeRef = useMemo(
    () => skill.references.find((r) => r.path === refPath) ?? skill.references[0] ?? null,
    [skill.references, refPath]
  );

  const where = skillWhere(skill);
  const createdBy = skillAuthor(skill.createdBy, agentLabel);
  const lastChangedBy = skillAuthor(skill.lastChange, agentLabel);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRefPath = tab === "references" ? activeRef?.path ?? null : null;

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [tab, activeRefPath]);

  return (
    <div
      ref={scrollRef}
      data-slot="skill-body-scroll"
      className={cn(
        "flex min-w-0 flex-1 flex-col",
        embedded ? "min-h-0 overflow-y-auto" : "overflow-hidden rounded-lg border border-border bg-background"
      )}
    >
      <div className={cn("flex min-w-0 shrink-0 flex-col gap-2.5 border-b border-border-soft", embedded ? "px-5 pt-4 pb-3" : "px-3.5 pt-3.5 pb-3")}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="min-w-0 break-words font-mono text-sm font-semibold text-foreground">{skill.name}</h2>
          <span
            className={cn(
              "rounded-sm bg-sel px-1.5 py-0.5 text-2xs",
              skill.scope === "user" ? "font-medium text-foreground" : "text-chrome"
            )}
          >
            {where}
          </span>
          {skill.status === "archived" && (
            <span className="rounded-sm bg-amber/15 px-1.5 py-0.5 text-2xs text-amber">
              Archived{skill.archivedReason ? ` · ${skill.archivedReason}` : ""}
            </span>
          )}
          {skill.status === "available" && skill.uses30 === 0 && (
            <span
              data-slot="skill-idle-badge"
              title={
                skill.idleLifecycle?.state === "dormant_paused"
                  ? "This scope has been dormant, so automatic archival is paused until active work resumes."
                  : skill.idleLifecycle?.state === "tidy_review"
                    ? "Idle 30+ days across active work: Skill tidy reviews before 60-day automatic archival."
                    : undefined
              }
              className="rounded-sm border border-dashed border-border px-1.5 py-0.5 text-2xs text-faint"
            >
              {skill.idleLifecycle?.state === "dormant_paused"
                ? "0 uses (30d) · Auto-archive paused"
                : skill.idleLifecycle?.state === "tidy_review"
                  ? "0 uses (30d) · Tidy review"
                  : "0 uses (30d)"}
            </span>
          )}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{skill.description}</p>
        <div
          data-slot="skill-facts"
          className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 rounded-md border border-border-soft bg-panel px-3 py-2 @min-[36rem]:grid-cols-4"
        >
          <div className="flex min-w-0 flex-col">
            <span className="text-2xs text-chrome">Uses (30 days)</span>
            <span className="num text-xs font-medium text-foreground">
              {skill.uses30}
              {skill.uses90 > skill.uses30 ? (
                <span className="ml-1 font-normal text-2xs text-faint">({skill.uses90} in 90d)</span>
              ) : null}
            </span>
            <span className="truncate text-2xs text-faint">
              {skill.lastUsedAt ? `Last used ${formatRelativeTime(skill.lastUsedAt)}` : "Never used"}
            </span>
            {skill.status === "available" && skill.idleLifecycle?.state === "dormant_paused" ? (
              <span data-slot="skill-idle-lifecycle" className="truncate text-2xs text-faint">
                Auto-archive paused ({skill.scope === "project" ? "project" : "scope"} dormant)
              </span>
            ) : skill.status === "available" && skill.idleLifecycle?.state === "tidy_review" ? (
              <span data-slot="skill-idle-lifecycle" className="truncate text-2xs text-faint">
                {skill.idleLifecycle.daysUntilArchive === null
                  ? "Tidy review · waiting for active days to auto-archive"
                  : skill.idleLifecycle.daysUntilArchive > 0
                    ? `Auto-archives in ${skill.idleLifecycle.daysUntilArchive}d if active`
                    : "Eligible for 60d auto-archive"}
              </span>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-col">
            <span className="text-2xs text-chrome">Scope</span>
            <span className="truncate text-xs font-medium text-foreground" title={where}>{where}</span>
            <span className="truncate text-2xs text-faint" title={`Created by ${createdBy}`}>
              Created by {createdBy}
            </span>
          </div>
          <div className="flex min-w-0 flex-col">
            <span className="text-2xs text-chrome">Revision</span>
            <span className="num text-xs font-medium text-foreground">
              v{skill.revision}
            </span>
            <span className="truncate text-2xs text-faint">
              Body {skill.body.length.toLocaleString("en-US")} chars
              {skill.references.length > 0 ? ` · ${skill.references.length} ${skill.references.length === 1 ? "ref" : "refs"}` : ""}
            </span>
          </div>
          <div className="flex min-w-0 flex-col">
            <span className="text-2xs text-chrome">Last changed</span>
            <span className="text-xs font-medium text-foreground">{formatRelativeTime(skill.lastChange.at)}</span>
            <span className="truncate text-2xs text-faint" title={lastChangedBy}>
              {lastChangedBy}
            </span>
          </div>
        </div>
        <div data-slot="skill-tabs" className="pt-0.5">
          <PillTabs items={tabs} value={tab} onChange={setTab} aria-label="Skill views" />
        </div>
      </div>

      <div className={cn("min-w-0 flex-1", embedded ? "px-5 py-4" : "px-3.5 py-3.5")}>
        {tab === "skill" ? (
          <div className="min-w-0">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-mono text-2xs text-chrome">SKILL.md</span>
              <CopyButton text={skill.body} label="Copy skill" className="-my-1" />
            </div>
            <MarkdownView text={skill.body} />
            {skill.references.length > 0 && (
              <div data-slot="skill-references-strip" className="mt-4 flex flex-col gap-2 border-t border-border-soft pt-3">
                <div className="text-2xs font-medium text-chrome">On-demand references</div>
                <div className="flex min-w-0 flex-wrap gap-1.5 pointer-coarse:gap-y-3">
                  {skill.references.map((ref) => (
                    <button
                      key={ref.path}
                      type="button"
                      title={`references/${ref.path}`}
                      onClick={() => onRef(ref.path)}
                      className="hit relative inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-sm border border-border bg-sel/50 px-2 py-1 font-mono text-2xs text-foreground hover:bg-sel focus-visible:-outline-offset-2 pointer-coarse:min-h-8"
                    >
                      <span className="min-w-0 truncate">references/{ref.path}</span>
                      <span className="shrink-0 font-sans text-chrome">{ref.chars.toLocaleString("en-US")} chars</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : tab === "references" && activeRef ? (
          <div data-slot="skill-references-view" className="flex min-w-0 flex-col gap-3">
            <div className="flex min-w-0 flex-wrap gap-1.5 pointer-coarse:gap-y-3">
              {skill.references.map((ref) => {
                const selected = ref.path === activeRef.path;
                return (
                  <button
                    key={ref.path}
                    type="button"
                    title={ref.path}
                    data-slot="reference-item"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => onRef(ref.path)}
                    className={cn(
                      "hit relative inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-sm border px-2 py-1 font-mono text-2xs focus-visible:-outline-offset-2 pointer-coarse:min-h-8",
                      selected
                        ? "border-foreground/30 bg-sel font-medium text-foreground"
                        : "border-border text-muted-foreground hover:bg-sel/60 hover:text-foreground"
                    )}
                  >
                    <span className="min-w-0 truncate">{ref.path}</span>
                    <span className="shrink-0 font-sans text-chrome">{ref.chars.toLocaleString("en-US")} chars</span>
                  </button>
                );
              })}
            </div>
            <div className="min-w-0 rounded-md border border-border">
              <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border bg-sel/40 px-3 py-1.5">
                <span className="min-w-0 truncate font-mono text-xs font-medium text-foreground">references/{activeRef.path}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="text-2xs text-chrome">{activeRef.chars.toLocaleString("en-US")} chars</span>
                  <CopyButton key={activeRef.path} text={activeRef.content} label="Copy reference" className="-my-1 -mr-1" />
                </span>
              </div>
              <div className="min-w-0 px-3 py-2.5">
                <MarkdownView text={activeRef.content} />
              </div>
            </div>
          </div>
        ) : (
          <SkillHistory skillId={skill.id} versions={versions} open={revision ?? versions[0]?.revision ?? null} onOpen={onRevision} agentLabel={agentLabel} refreshKey={refreshKey} />
        )}
      </div>

      <div className="mt-auto shrink-0 border-t border-border-soft bg-panel/60 px-4 py-2 text-2xs text-chrome">
        Ask your agent to edit, revert, or archive this skill.
      </div>
    </div>
  );
}
