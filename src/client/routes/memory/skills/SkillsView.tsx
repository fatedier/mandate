import { useEffect, useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { useSearchParams } from "react-router";
import type { LearnedSkillSummaryDto } from "@shared/api-contracts";
import { SimpleSelect } from "@/components/ui/select";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { useElementWidth } from "@/hooks/useElementWidth";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { formatRelativeTime } from "@/lib/format";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { withParam } from "@/lib/url-params";
import { cn } from "@/lib/utils";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { SkillDetail } from "./SkillDetail";
import { skillWhere } from "./skill-copy";
import {
  bucketCounts,
  DEFAULT_SKILL_FILTERS,
  filterAndSortSkills,
  SKILL_SORT_OPTIONS,
  skillScopeOptions,
  type SkillBucket,
  type SkillSort,
  type SkillWorkbenchFilters
} from "./skill-list-model";
import { useLearnedSkills } from "./use-learned-skills";

const EMPTY_SKILLS: LearnedSkillSummaryDto[] = [];
const EMPTY_PROJECTS: Array<{ id: string; name: string }> = [];
/** Matches the workbench's `@min-[48rem]` (768px) container split breakpoint. */
const SPLIT_MIN_WIDTH_PX = 768;

/**
 * Memory → Skills: master-detail workbench on desktop (left searchable,
 * sortable list; right live detail with Skill / References / History),
 * collapsing to list → full-screen detail drill-down on phones and narrow
 * panes. Deep links (`skill`, `revision`, `ref`) work identically in both.
 */
export function SkillsView({
  refreshKey = 0,
  onLoadingChange
}: {
  refreshKey?: number;
  onLoadingChange?: (loading: boolean) => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const open = searchParams.get("skill");
  const revisionParam = Number(searchParams.get("revision"));
  const revision = Number.isInteger(revisionParam) && revisionParam > 0 ? revisionParam : null;
  const refPath = searchParams.get("ref");

  const [hostRef, hostWidth] = useElementWidth<HTMLDivElement>();
  const viewportSplit = useMediaQuery("(min-width: 960px)");
  // Align JS split/drill-down mode with the CSS `@min-[48rem]` container query
  // once measured; fall back to viewport media query before layout (e.g. tests).
  const isSplit = hostWidth > 0 ? hostWidth >= SPLIT_MIN_WIDTH_PX : viewportSplit;
  const [filters, setFilters] = useState<SkillWorkbenchFilters>(DEFAULT_SKILL_FILTERS);
  const { data, error, loading, reload } = useLearnedSkills(refreshKey);
  const agentLabel = usePersonalAgentStore((s) => personalAgentLabel(s.agent));

  useEffect(() => {
    onLoadingChange?.(loading);
    return () => {
      onLoadingChange?.(false);
    };
  }, [loading, onLoadingChange]);

  const allSkills = data?.skills ?? EMPTY_SKILLS;
  const projects = data?.projects ?? EMPTY_PROJECTS;

  const filtered = useMemo(
    () => filterAndSortSkills(allSkills, filters, agentLabel),
    [allSkills, filters, agentLabel]
  );
  const counts = useMemo(
    () => bucketCounts(allSkills, filters.scope),
    [allSkills, filters.scope]
  );
  const scopes = useMemo(
    () => skillScopeOptions(allSkills, projects, filters.bucket),
    [allSkills, projects, filters.bucket]
  );

  const openSkill = (id: string) =>
    setSearchParams(
      (prev) => withParam(withParam(withParam(prev, "skill", id), "revision", null), "ref", null)
    );
  const clearSkill = (replace = false) =>
    setSearchParams(
      (prev) => withParam(withParam(withParam(prev, "skill", null), "revision", null), "ref", null),
      { replace }
    );
  const setRevision = (next: number | null) =>
    setSearchParams(
      (prev) => withParam(withParam(prev, "revision", next === null ? null : String(next)), "ref", null),
      { replace: true }
    );
  const setRef = (next: string | null) =>
    setSearchParams(
      (prev) => withParam(withParam(prev, "ref", next), "revision", null),
      { replace: true }
    );

  // When the user actively changes filters/search on desktop and the open skill
  // is no longer in the matching set, release the URL pin so the right pane
  // smoothly follows the first matching skill (deep links are never disturbed).
  const updateFilters = (next: SkillWorkbenchFilters) => {
    setFilters(next);
    if (open && data) {
      const stillMatches = filterAndSortSkills(allSkills, next, agentLabel).some((s) => s.id === open);
      if (!stillMatches) clearSkill(true);
    }
  };

  // Narrow / phone drill-down: open skill takes the full column with Back.
  if (!isSplit && open) {
    return (
      <div ref={hostRef} className="min-w-0">
        <SkillDetail
          key={open}
          id={open}
          revision={revision}
          refPath={refPath}
          refreshKey={refreshKey}
          onRevision={setRevision}
          onRef={setRef}
          onBack={() => clearSkill(false)}
        />
      </div>
    );
  }

  // On desktop split, show the explicitly opened skill (including deep links
  // to archived skills or while the list loads), else the first matching row.
  const activeId = isSplit ? (open ?? filtered[0]?.id ?? null) : null;
  const hasFilters = filters.scope !== "all" || filters.bucket !== "available" || filters.query.trim().length > 0;

  const listPane = (
    <div
      data-slot="skills-list-pane"
      className={cn(
        "flex min-h-0 min-w-0 flex-col bg-panel",
        isSplit
          ? "max-h-[320px] border-b border-border @min-[48rem]:max-h-[max(360px,calc(100vh-12rem))] @min-[48rem]:border-b-0 @min-[48rem]:border-r"
          : "overflow-hidden rounded-lg border border-border"
      )}
    >
      <div className="flex shrink-0 flex-col gap-2 border-b border-border-soft p-3 pointer-coarse:gap-3.5">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-chrome" aria-hidden />
          <input
            type="search"
            value={filters.query}
            aria-label="Search skills"
            placeholder="Search skills…"
            className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-7 text-xs outline-none placeholder:text-chrome focus:border-ring [&::-webkit-search-cancel-button]:hidden"
            onChange={(event) => updateFilters({ ...filters, query: event.target.value })}
          />
          {filters.query && (
            <button
              type="button"
              aria-label="Clear search"
              className="hit absolute right-2 text-chrome hover:text-foreground"
              onClick={() => updateFilters({ ...filters, query: "" })}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 pointer-coarse:gap-y-4">
          <SimpleSelect
            aria-label="Scope"
            className="min-w-0 flex-1"
            value={filters.scope}
            options={scopes.some((s) => s.value === filters.scope) ? scopes : [...scopes, { value: filters.scope, label: filters.scope.slice("project:".length) }]}
            onValueChange={(scope) => updateFilters({ ...filters, scope })}
          />
          <SimpleSelect
            aria-label="Sort"
            className="min-w-0 flex-1"
            value={filters.sort}
            options={SKILL_SORT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            onValueChange={(sort) => updateFilters({ ...filters, sort: sort as SkillSort })}
          />
        </div>
        <div data-slot="skill-status-pills" className="flex flex-wrap items-center gap-1.5 pointer-coarse:mt-1 pointer-coarse:gap-y-5">
          {([
            ["available", "Available", counts.available],
            ["unused", "Unused 30d", counts.unused],
            ["archived", "Archived", counts.archived]
          ] as Array<[SkillBucket, string, number]>).map(([bucket, label, count]) => {
            const active = filters.bucket === bucket;
            return (
              <button
                key={bucket}
                type="button"
                data-slot="skill-status-pill"
                data-bucket={bucket}
                aria-pressed={active}
                onClick={() => updateFilters({ ...filters, bucket })}
                className={cn(
                  "hit relative inline-flex h-6.5 items-center gap-1.5 rounded-full border px-2.5 text-2xs transition-colors",
                  active
                    ? "border-foreground/30 bg-sel font-medium text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-sel hover:text-foreground"
                )}
              >
                <span>{label}</span>
                <span className={cn("num text-[10px]", active ? "text-foreground" : "text-chrome")}>{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {error ? (
          <div className="p-3">
            <InlineError detail={error} onRetry={reload}>Couldn't load skills.</InlineError>
          </div>
        ) : !data ? (
          <LoadingLine className="p-3" />
        ) : allSkills.length === 0 ? (
          <p className="px-4 py-8 text-center text-xs leading-relaxed text-muted-foreground">
            No learned skills yet. They're written from finished work when an agent asks for a review; you'll be told when one is written.
          </p>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
            <p className="text-xs text-muted-foreground">No skills match your filters.</p>
            {hasFilters && (
              <button
                type="button"
                onClick={() => updateFilters(DEFAULT_SKILL_FILTERS)}
                className="hit relative text-2xs text-chrome underline underline-offset-2 hover:text-foreground"
              >
                Clear filters
              </button>
            )}
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-border-soft">
            {filtered.map((skill) => (
              <SkillRow
                key={skill.id}
                skill={skill}
                selected={isSplit && skill.id === activeId}
                onOpen={() => openSkill(skill.id)}
              />
            ))}
          </ul>
        )}
      </div>

      {!isSplit && (
        <div className="border-t border-border-soft bg-panel px-3 py-2 text-2xs text-chrome">
          To change a skill, ask your agent: undo a change, go back to a revision, archive, restore or move it.
        </div>
      )}
    </div>
  );

  if (!isSplit) {
    return <div ref={hostRef} className="min-w-0">{listPane}</div>;
  }

  return (
    <div ref={hostRef} className="min-w-0">
      <div
        data-slot="skills-workbench"
        className="grid min-h-[min(560px,max(360px,calc(100vh-12rem)))] min-w-0 grid-cols-1 overflow-hidden rounded-lg border border-border bg-background @min-[48rem]:grid-cols-[300px_minmax(0,1fr)] @min-[60rem]:grid-cols-[340px_minmax(0,1fr)] @min-[72rem]:grid-cols-[360px_minmax(0,1fr)]"
      >
        {listPane}
        <div className="flex min-h-0 min-w-0 flex-col @min-[48rem]:max-h-[max(360px,calc(100vh-12rem))]">
          {activeId ? (
            <SkillDetail
              key={activeId}
              id={activeId}
              revision={open === activeId ? revision : null}
              refPath={open === activeId ? refPath : null}
              refreshKey={refreshKey}
              onRevision={(next) => {
                if (open !== activeId) {
                  setSearchParams(
                    (prev) => withParam(withParam(withParam(prev, "skill", activeId), "revision", next === null ? null : String(next)), "ref", null),
                    { replace: true }
                  );
                } else {
                  setRevision(next);
                }
              }}
              onRef={(next) => {
                if (open !== activeId) {
                  setSearchParams(
                    (prev) => withParam(withParam(withParam(prev, "skill", activeId), "ref", next), "revision", null),
                    { replace: true }
                  );
                } else {
                  setRef(next);
                }
              }}
              embedded
            />
          ) : !data && !error ? (
            <div className="p-4">
              <LoadingLine />
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <p className="text-xs text-muted-foreground">
                {error
                  ? "Select a skill once the list loads."
                  : allSkills.length === 0
                    ? "Learned skills appear here with their instructions, references, and revision history."
                    : "No skills match your filters."}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SkillRow({ skill, selected, onOpen }: { skill: LearnedSkillSummaryDto; selected: boolean; onOpen: () => void }) {
  const where = skillWhere(skill);
  return (
    <li data-slot="skill-row" data-selected={selected ? "true" : undefined} className="relative min-w-0">
      {selected && <span aria-hidden className="pointer-events-none absolute bottom-1.5 left-0 top-1.5 w-[2.5px] rounded-r bg-status-review" />}
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onOpen}
        className={cn(
          "flex w-full min-w-0 flex-col gap-1 px-3 py-2.5 text-left transition-colors focus-visible:-outline-offset-2 pointer-coarse:py-3.5",
          selected ? "bg-pick" : "hover:bg-sel"
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span data-slot="skill-name" className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">{skill.name}</span>
          <span
            data-slot="skill-uses"
            title={`Uses (30 days): ${skill.uses30}`}
            className={cn(
              "num shrink-0 rounded-full px-1.5 text-[10.5px] leading-4",
              skill.uses30 > 0 ? "bg-live/12 font-medium text-live" : "bg-muted text-faint"
            )}
          >
            {skill.uses30}
          </span>
        </span>
        <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{skill.description}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-chrome">
          {/* A long project name is cut at half the row, never past it, and
              leaves room for the remaining metadata. */}
          <span
            data-slot="skill-where"
            className={cn(
              "min-w-0 max-w-[50%] truncate rounded-sm bg-sel px-1.5",
              skill.scope === "user" ? "font-medium text-foreground" : "text-chrome"
            )}
          >
            {where}
          </span>
          <span className="num">v{skill.revision}</span>
          {skill.referenceCount > 0 && (
            <span data-slot="skill-ref-count" className="num">
              {skill.referenceCount} {skill.referenceCount === 1 ? "ref" : "refs"}
            </span>
          )}
          <span className="ml-auto shrink-0">
            {skill.lastUsedAt ? formatRelativeTime(skill.lastUsedAt) : "Never used"}
          </span>
        </span>
      </button>
    </li>
  );
}
