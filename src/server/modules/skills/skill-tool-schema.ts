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
  path: z.string().min(1).describe("Flat lowercase filename under references/ (no slashes)."),
  content: z.string().nullable().describe("Full reference text, or null to delete.")
});

const FIELDS = {
  path: z.string().nullable().optional().describe("Read: filename in references/ (omit for skill body)."),
  revision: z.number().int().nullable().optional().describe("Optional revision from `skill` (`read`) for stale-edit checking."),
  old_text: z.string().nullable().optional().describe("Patch: exact single-occurrence passage to replace."),
  new_text: z.string().nullable().optional().describe("Patch: replacement text (empty deletes)."),
  body: z.string().nullable().optional().describe("Create/rewrite/merge (or optional restore): full skill body."),
  description: z.string().nullable().optional().describe("Create (or optional on patch/rewrite/restore): one-sentence description."),
  references: z.array(REFERENCE_ENTRY).nullable().optional().describe("Upsert/delete (`content: null`) on-demand reference files; unlisted kept."),
  absorbed: z.array(z.object({
    name: z.string().min(1).describe("Skill name."),
    revision: z.number().int().describe("Revision from `read`.")
  })).nullable().optional().describe("Merge: skills merged into this one."),
  to_revision: z.number().int().nullable().optional().describe("Revert: target revision (omit to undo last change)."),
  scope: z.string().nullable().optional().describe("Create/move: `global` or project name."),
  reason: z.string().nullable().optional().describe("Required for writes: one-sentence reason."),
  focus: z.string().nullable().optional().describe("Review: one-sentence focus (user's words when asked)."),
  thread: z.string().nullable().optional().describe("Review: source thread (title, worker name, or id; default this one).")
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

function describeForActions(field: Field, actions: readonly SkillAction[]): string | null {
  const has = (a: SkillAction) => actions.includes(a);
  if (field === "description") {
    const optionalOn = (["patch", "rewrite", "merge", "restore"] as const).filter(has);
    if (has("create")) {
      return optionalOn.length > 0
        ? `Create (or optional on ${optionalOn.join("/")}): one-sentence description.`
        : "Create: one-sentence description.";
    }
    return `Optional updated one-sentence description (${optionalOn.join("/")}).`;
  }
  if (field === "body") {
    const requiredOn = (["create", "rewrite", "merge"] as const).filter(has);
    const suffix = has("restore") ? " (or optional restore)" : "";
    const lead = requiredOn.map((a, i) => (i === 0 ? a[0]!.toUpperCase() + a.slice(1) : a)).join("/");
    return `${lead}${suffix}: full skill body.`;
  }
  if (field === "scope") {
    const scopeOn = (["create", "move"] as const).filter(has);
    const lead = scopeOn.map((a, i) => (i === 0 ? a[0]!.toUpperCase() + a.slice(1) : a)).join("/");
    return `${lead}: \`global\` or project name.`;
  }
  return null;
}

function buildSkillParams<const A extends readonly [SkillAction, ...SkillAction[]]>(
  actions: A,
  options: { optionalName?: boolean; nameDescription?: string } = {}
) {
  const used = new Set(actions.flatMap((action) => USES[action]));
  const canCreate = (actions as readonly SkillAction[]).includes("create");
  const fields = Object.fromEntries(
    (Object.keys(FIELDS) as Field[])
      .filter((field) => used.has(field))
      .map((field) => {
        const dynamicDesc = describeForActions(field, actions);
        if (dynamicDesc) {
          return [field, z.string().nullable().optional().describe(dynamicDesc)];
        }
        return [field, FIELDS[field]];
      })
  );
  const nameField = options.optionalName
    ? z.string().nullable().optional().describe(options.nameDescription ?? `Skill name from ${AVAILABLE_SKILLS_TAG} (required except \`review\`).`)
    : z.string().min(1).describe(
        options.nameDescription ??
        (canCreate ? "Skill name (short lowercase-hyphen name for create)." : `Skill name from ${AVAILABLE_SKILLS_TAG}.`)
      );
  return z.object({
    action: z.enum(actions),
    name: nameField,
    ...(fields as Partial<typeof FIELDS>)
  });
}

/** Each caller's `skill` tool schema, registered in tool-schema-catalog.ts. */
export const WORKER_SKILL_PARAMS = buildSkillParams(WORKER_SKILL_ACTIONS);
export const AGENT_SKILL_PARAMS = buildSkillParams(AGENT_SKILL_ACTIONS, { optionalName: true });
export const REVIEW_SKILL_PARAMS = buildSkillParams(REVIEW_SKILL_ACTIONS);
export const TIDY_SKILL_PARAMS = buildSkillParams(TIDY_SKILL_ACTIONS, { nameDescription: "Learned skill name." });

/** Normalized shape every handler reads; fields omitted by a caller's schema are undefined. */
export interface SkillToolArgs {
  action: SkillAction;
  name?: string | null | undefined;
  path?: string | null | undefined;
  revision?: number | null | undefined;
  old_text?: string | null | undefined;
  new_text?: string | null | undefined;
  body?: string | null | undefined;
  description?: string | null | undefined;
  references?: Array<{ path: string; content: string | null }> | null | undefined;
  absorbed?: Array<{ name: string; revision: number }> | null | undefined;
  to_revision?: number | null | undefined;
  scope?: string | null | undefined;
  reason?: string | null | undefined;
  focus?: string | null | undefined;
  thread?: string | null | undefined;
}
