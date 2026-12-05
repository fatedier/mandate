import { z } from "zod";
import { AVAILABLE_SKILLS_TAG } from "./skill-shared.js";

export type SkillAction = "read" | "create" | "patch" | "rewrite" | "merge" | "revert" | "archive" | "restore" | "move" | "review";

export const WORKER_SKILL_ACTIONS = ["read"] as const satisfies readonly SkillAction[];
export const AGENT_SKILL_ACTIONS = ["read", "patch", "rewrite", "revert", "archive", "restore", "move", "review"] as const satisfies readonly SkillAction[];
export const REVIEW_SKILL_ACTIONS = ["read", "create", "patch", "rewrite", "restore"] as const satisfies readonly SkillAction[];
export const TIDY_SKILL_ACTIONS = ["read", "merge", "rewrite", "move", "archive"] as const satisfies readonly SkillAction[];

export const SKILL_TOOL_DESCRIPTIONS = {
  worker: `Read a named skill from the ${AVAILABLE_SKILLS_TAG} list, or read one of its on-demand reference files by passing \`path\`.`,
  agent: `Read or manage skills. Use \`read\` to load a skill from ${AVAILABLE_SKILLS_TAG} (or pass \`path\` to read one of its reference files). For learned skills you loaded, use \`patch\` or \`rewrite\` to fix steps or update on-demand \`references\`, \`revert\` to undo a change, \`archive\`/\`restore\`/\`move\` to manage lifecycle or scope, or \`review\` to queue a background review of finished work.`,
  review: "Read a learned skill (or one of its `references` via `path`), or make this review's one change: `create`, `patch`, `rewrite`, or `restore` (with optional on-demand `references`). Changes are saved when the review ends well; calling again on the same skill replaces the staged change.",
  tidy: "Read a learned skill (or one of its `references` via `path`), or stage one of this tidy's changes (at most five, each skill once): `merge` overlapping skills, `rewrite` (optionally moving details into `references`), `move` scope, or `archive`. Staged changes are saved together when the tidy ends well; calling again on the same skill replaces its change."
} as const;

const REFERENCE_ENTRY = z.object({
  path: z.string().min(1).describe("Reference filename under references/ (flat lowercase name like 'troubleshooting.md'; no slashes)."),
  content: z.string().nullable().describe("Full reference text to create or overwrite, or null to delete this reference.")
});

const FIELDS = {
  path: z.string().min(1).optional().describe("For read: filename inside the skill's references/ (e.g. 'troubleshooting.md'). Omit to load the skill body."),
  revision: z.number().int().optional().describe("The revision you read with `skill` (`action: \"read\"`). Needed to change a skill you read."),
  old_text: z.string().optional().describe("For patch: the passage to replace in the body, copied exactly as you read it. It must occur once."),
  new_text: z.string().optional().describe("For patch: the replacement for `old_text`; empty deletes it."),
  body: z.string().optional().describe("For create, rewrite, and merge: the skill's whole body text. For restore: a new body, only if it needs one."),
  description: z.string().optional().describe("For create, and when the kind of work a skill covers changed: one sentence on the kind of work it is for."),
  references: z.array(REFERENCE_ENTRY).optional().describe("For create, patch, rewrite, merge, and restore: on-demand reference files to upsert or remove (`content: null`). Unlisted references are kept."),
  absorbed: z.array(z.object({
    name: z.string().min(1).describe("The skill's name, as in the skills list."),
    revision: z.number().int().describe("The revision you read with `skill` (`action: \"read\"`).")
  })).optional().describe("For merge: the skills merged into this one, each with the revision you read."),
  to_revision: z.number().int().optional().describe("For revert: the revision to go back to. Leave out to undo the last change."),
  scope: z.string().optional().describe("For create and move: global, or the project's name."),
  reason: z.string().min(1).optional().describe("Required for write actions: one sentence saying why — what was wrong and how you know, what the work showed, or what the user asked."),
  focus: z.string().min(1).optional().describe("For review: what to keep, in one sentence — the user's words when the user asked."),
  thread: z.string().optional().describe("For review: the conversation where the work was done (title, worker name, or thread id). Default: this one.")
};
type Field = keyof typeof FIELDS;

/** What each action reads besides `action` and `name`. */
const USES: Record<SkillAction, readonly Field[]> = {
  read: ["path"],
  create: ["description", "body", "references", "scope", "reason"],
  patch: ["revision", "old_text", "new_text", "description", "references", "reason"],
  rewrite: ["revision", "body", "description", "references", "reason"],
  merge: ["revision", "absorbed", "body", "description", "references", "reason"],
  revert: ["to_revision", "reason"],
  archive: ["revision", "reason"],
  restore: ["revision", "body", "description", "references", "reason"],
  move: ["revision", "scope", "reason"],
  review: ["focus", "thread"]
};

function buildSkillParams<const A extends readonly [SkillAction, ...SkillAction[]]>(
  actions: A,
  options: { optionalName?: boolean } = {}
) {
  const used = new Set(actions.flatMap((action) => USES[action]));
  const fields = Object.fromEntries(
    (Object.keys(FIELDS) as Field[])
      .filter((field) => used.has(field))
      .map((field) => [field, FIELDS[field]])
  );
  const nameField = options.optionalName
    ? z.string().min(1).optional().describe(`The skill name from ${AVAILABLE_SKILLS_TAG}. Required for every action except \`review\`.`)
    : z.string().min(1).describe(`The skill name from the skills list. For create: short lowercase name with hyphens.`);
  return z.object({
    action: z.enum(actions).describe(`What to do: ${actions.join(", ")}.`),
    name: nameField,
    ...(fields as Partial<typeof FIELDS>)
  });
}

/** Each caller's `skill` tool schema, registered in tool-schema-catalog.ts. */
export const WORKER_SKILL_PARAMS = buildSkillParams(WORKER_SKILL_ACTIONS);
export const AGENT_SKILL_PARAMS = buildSkillParams(AGENT_SKILL_ACTIONS, { optionalName: true });
export const REVIEW_SKILL_PARAMS = buildSkillParams(REVIEW_SKILL_ACTIONS);
export const TIDY_SKILL_PARAMS = buildSkillParams(TIDY_SKILL_ACTIONS);

/** Normalized shape every handler reads; fields omitted by a caller's schema are undefined. */
export interface SkillToolArgs {
  action: SkillAction;
  name?: string | undefined;
  path?: string | undefined;
  revision?: number | undefined;
  old_text?: string | undefined;
  new_text?: string | undefined;
  body?: string | undefined;
  description?: string | undefined;
  references?: Array<{ path: string; content: string | null }> | undefined;
  absorbed?: Array<{ name: string; revision: number }> | undefined;
  to_revision?: number | undefined;
  scope?: string | undefined;
  reason?: string | undefined;
  focus?: string | undefined;
  thread?: string | undefined;
}
