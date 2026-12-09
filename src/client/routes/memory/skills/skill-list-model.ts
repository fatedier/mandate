import type { LearnedSkillSummaryDto } from "@shared/api-contracts";
import { skillAuthor, skillWhere } from "./skill-copy";

export type SkillBucket = "available" | "unused" | "archived";
export type SkillSort = "uses" | "recent" | "updated" | "name";

export interface SkillWorkbenchFilters {
  /** "all", "global", or "project:<id>". */
  scope: string;
  bucket: SkillBucket;
  sort: SkillSort;
  query: string;
}

export const DEFAULT_SKILL_FILTERS: SkillWorkbenchFilters = {
  scope: "all",
  bucket: "available",
  sort: "uses",
  query: ""
};

export const SKILL_SORT_OPTIONS: ReadonlyArray<{ value: SkillSort; label: string }> = [
  { value: "uses", label: "Most used" },
  { value: "recent", label: "Recently used" },
  { value: "updated", label: "Recently changed" },
  { value: "name", label: "Name A–Z" }
];

export function matchesSkillScope(skill: LearnedSkillSummaryDto, scope: string): boolean {
  if (scope === "all") return true;
  if (scope === "global") return skill.scope === "user";
  if (scope.startsWith("project:")) return skill.scope === "project" && skill.projectId === scope.slice("project:".length);
  return true;
}

export function matchesSkillBucket(skill: LearnedSkillSummaryDto, bucket: SkillBucket): boolean {
  if (bucket === "archived") return skill.status === "archived";
  if (skill.status !== "available") return false;
  return bucket === "unused" ? skill.uses30 === 0 : true;
}

export function matchesSkillQuery(skill: LearnedSkillSummaryDto, query: string, agentLabel: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return skill.name.toLowerCase().includes(needle)
    || skill.description.toLowerCase().includes(needle)
    || skillWhere(skill).toLowerCase().includes(needle)
    || skillAuthor(skill.lastChange, agentLabel).toLowerCase().includes(needle)
    || (skill.lastChange.reason ?? "").toLowerCase().includes(needle);
}

function isoTime(value: string | null | undefined): number {
  if (!value) return -1;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? -1 : parsed;
}

export function compareSkills(a: LearnedSkillSummaryDto, b: LearnedSkillSummaryDto, sort: SkillSort): number {
  if (sort === "uses") {
    return (b.uses30 - a.uses30) || (isoTime(b.lastUsedAt) - isoTime(a.lastUsedAt)) || a.name.localeCompare(b.name);
  }
  if (sort === "recent") {
    return (isoTime(b.lastUsedAt) - isoTime(a.lastUsedAt)) || (b.uses30 - a.uses30) || a.name.localeCompare(b.name);
  }
  if (sort === "updated") {
    return (isoTime(b.lastChange.at) - isoTime(a.lastChange.at)) || a.name.localeCompare(b.name);
  }
  return a.name.localeCompare(b.name);
}

/** Counts per status bucket within the chosen scope (so pill counts match what
 *  clicking each pill reveals). */
export function bucketCounts(skills: readonly LearnedSkillSummaryDto[], scope: string): Record<SkillBucket, number> {
  let available = 0;
  let unused = 0;
  let archived = 0;
  for (const skill of skills) {
    if (!matchesSkillScope(skill, scope)) continue;
    if (skill.status === "archived") archived += 1;
    else {
      available += 1;
      if (skill.uses30 === 0) unused += 1;
    }
  }
  return { available, unused, archived };
}

/** Scope select options annotated with the skill count in the active bucket. */
export function skillScopeOptions(
  skills: readonly LearnedSkillSummaryDto[],
  projects: ReadonlyArray<{ id: string; name: string }>,
  bucket: SkillBucket
): Array<{ value: string; label: string }> {
  let total = 0;
  let userScopeCount = 0;
  const byProject = new Map<string, number>();
  for (const skill of skills) {
    if (!matchesSkillBucket(skill, bucket)) continue;
    total += 1;
    if (skill.scope === "user") userScopeCount += 1;
    else if (skill.projectId) byProject.set(skill.projectId, (byProject.get(skill.projectId) ?? 0) + 1);
  }
  return [
    { value: "all", label: `All scopes (${total})` },
    { value: "global", label: `Global (${userScopeCount})` },
    ...projects.map((p) => ({ value: `project:${p.id}`, label: `${p.name} (${byProject.get(p.id) ?? 0})` }))
  ];
}

export function filterAndSortSkills(
  skills: readonly LearnedSkillSummaryDto[],
  filters: SkillWorkbenchFilters,
  agentLabel: string
): LearnedSkillSummaryDto[] {
  return skills
    .filter((skill) =>
      matchesSkillScope(skill, filters.scope)
      && matchesSkillBucket(skill, filters.bucket)
      && matchesSkillQuery(skill, filters.query, agentLabel)
    )
    .sort((a, b) => compareSkills(a, b, filters.sort));
}
