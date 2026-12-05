import type { NotifyRequest } from "../notifications/notification-service.js";
import type { LearnedSkill } from "./learned-skill-store.js";

export type SkillNoticeKind = "learned" | "archived";

const TITLES: Record<SkillNoticeKind, (name: string) => string> = {
  learned: (name) => `Skill learned: ${name}`,
  archived: (name) => `Skill archived: ${name}`
};

/** Where the owner sees a skill's change: its History, at that revision. */
export function skillRevisionLink(skillId: string, revision: number): string {
  return `/memory?view=skills&skill=${encodeURIComponent(skillId)}&revision=${revision}`;
}

/** The news notice for a learned skill's lifecycle event (created or archived):
 *  routine edits stay quiet in History and Activity. */
export function skillChangeNotice(kind: SkillNoticeKind, skill: Pick<LearnedSkill, "id" | "name" | "revision">, reason: string): NotifyRequest {
  return {
    source: "system",
    level: "news",
    matter: { key: `skill:${skill.id}:${skill.revision}`, link: skillRevisionLink(skill.id, skill.revision) },
    title: TITLES[kind](skill.name),
    text: reason
  };
}

/** The 60-day rule's day, as one news notice: how many it archived, their
 *  names, linked to the Skills view. `day` keeps one notice per day. */
export function unusedSkillsArchivedNotice(skills: ReadonlyArray<Pick<LearnedSkill, "id" | "name">>, day: string): NotifyRequest {
  return {
    source: "system",
    level: "news",
    matter: { key: `skills-unused:${day}`, link: "/memory?view=skills" },
    title: skills.length === 1 ? "1 unused skill archived" : `${skills.length} unused skills archived`,
    text: skills.map((s) => s.name).join(", ")
  };
}
