import type { ToolDefinition } from "../agent/tool-registry.js";
import { reviewMemoryParams } from "../memory/tools/memory-schema.js";
import { READONLY_MEMORY_DESCRIPTION } from "../memory/tools/memory.js";
import type { AgentStore } from "../agent/agent-store.js";
import type { AgentScope } from "../agent/tool-scope.js";
import { buildReadFileTool } from "../agent/tools/read-file.js";
import type { ReadImageOptions } from "../agent/tools/read-image.js";
import type { ChangeFields, LearnedSkill, LearnedSkillReferencePatch, LearnedSkillStore, LearnedSkillWhere } from "./learned-skill-store.js";
import { SKILL_MESSAGES } from "./learned-skill-store.js";
import { learnedSkillWhereText } from "./learned-skill-lines.js";
import { SKILL_TOOL_NAME } from "./skill-shared.js";
import { SKILL_TOOL_ERRORS, cleanReferencePath, given, parseReferencesArg, patched } from "./skill-tool.js";
import { REVIEW_SKILL_PARAMS, SKILL_TOOL_DESCRIPTIONS, type REVIEW_SKILL_ACTIONS, type SkillToolArgs } from "./skill-tool-schema.js";
import { SKILL_ADVICE_CHARS, skillWriteAdvice } from "./skill-write-advice.js";
import { renderTranscript, TRANSCRIPT_PAGE_CHARS, TRANSCRIPT_RESULT_CHARS } from "./skill-review-input.js";
import { FINISH_SCHEMA, READ_TRANSCRIPT_SCHEMA } from "./skill-review-schema.js";

/** The most messages one `read_transcript` call reads. */
const TRANSCRIPT_MAX_MESSAGES = 500;

export type ReviewOutcome = "none" | "created" | "changed" | "restored";

/** The review's one change, written when the run ends well: a run that
 *  fails (a limit, the model) saves nothing. */
export type StagedChange =
  | { kind: "create"; name: string; description: string; body: string; references?: LearnedSkillReferencePatch; where: LearnedSkillWhere; reason: string }
  | { kind: "change"; skillId: string; baseRevision: number; fields: Omit<ChangeFields, "by" | "threadId" | "runId" | "reason">; outcome: "changed" | "restored"; reason: string };

export interface ReviewState {
  /** The revision of each skill read with `skill` (`action: "read"`) in this run. */
  readRevisions: Map<string, number>;
  staged: StagedChange | null;
  finished: { reason: string } | null;
  /** The changes the length budget turned away, in order: kept on the run
   *  however it ends (its metadata's budgetRefusals). */
  refused: BudgetRefusal[];
}

/** A change refused for its length: the skill, what was asked, how long the
 *  skill would have been and how long it was (null for a new one). */
export interface BudgetRefusal {
  name: string;
  action: "create" | "patch" | "rewrite" | "restore";
  chars: number;
  before: number | null;
}

const chars = (n: number) => n.toLocaleString("en-US");

/** The length a review's body change is refused past. Its texts name the budget
 *  (SKILL_ADVICE_CHARS), never this: a writer told the number it is refused
 *  at shaves its text down to that number a few characters at a time. */
const REVIEW_REFUSED_PAST_CHARS = 7_000;

/** What a review may not do to a skill's body length: past REVIEW_REFUSED_PAST_CHARS
 *  a skill body only stays as long or gets shorter, and a new one starts within
 *  it. Detailed troubleshooting material belongs in on-demand `references`. */
export const REVIEW_TOOL_ERRORS = {
  notPart: "That thread is not part of this work.",
  noMessages: "There are no messages there.",
  continues: (seq: number) => `Continues at message ${seq}.`,
  outOfReach: "This skill is outside this review's scopes.",
  scope: "Give the scope: global, or the project's name.",
  noProject: (scope: string) => `There is no project named ${scope} in this review's scopes.`,
  oneChange: "You have made this review's one change.",
  notRead: "Read the skill with `skill` (`action: \"read\"`) in this review first.",
  stale: "The skill changed since you read it. Read it again.",
  notArchived: "This skill is not archived.",
  recentlyReviewed: "This skill was already changed by a review in the last 24 hours. Leave it as is unless you need to change a different skill, or finish without a change.",
  needs: (field: string) => `Give \`${field}\`.`,
  tooLong: (after: number, before: number) => `This change is not made: the skill body would be ${chars(after)} characters, well past the ${chars(SKILL_ADVICE_CHARS)} to keep within, and longer than the ${chars(before)} it is now. Move rare troubleshooting branches, error matrices, or long examples into on-demand \`references\`, fold what the work teaches into the steps it corrects, and bring the body back within ${chars(SKILL_ADVICE_CHARS)}, or finish without a change.`,
  newTooLong: (after: number) => `This skill is not made: at ${chars(after)} characters its body is well past the ${chars(SKILL_ADVICE_CHARS)} to keep within. Keep the core steps in the body and put detailed checklists or troubleshooting material into \`references\`, or finish without a change.`
} as const;

export interface ReviewToolsDeps {
  store: Pick<LearnedSkillStore, "getByName" | "validate" | "references" | "reference">;
  fileSkillNames: () => ReadonlySet<string>;
  agentStore: Pick<AgentStore, "getMessagesPage">;
  /** The reviewed conversation and its subagents' threads. */
  threadId: string;
  subagentThreadIds: readonly string[];
  /** The projects the review may write to, besides global. */
  projects: ReadonlyArray<{ id: string; name: string }>;
  projectName: (id: string) => string | null;
  /** What it looks up, reading only: memories and the chat history
   *  (reviewLookupTools). */
  lookupTools: readonly ToolDefinition[];
  /** How far the reviewed agent could read: `read` reads as far, no farther. */
  readScope: AgentScope;
  /** Whether a skill is inside its 24h post-review cooldown. */
  isRecentlyReviewed?: (skillId: string) => boolean;
  /** Whether the review's models take the image a read returns (readImagesFor). */
  readImages?: ReadImageOptions;
}

/** A staged change's answer, with what its text is told (skillWriteAdvice). */
const withAdvice = (answer: Record<string, unknown>, advice: string[]) => (advice.length > 0 ? { ...answer, advice } : answer);

/** The review's tools over one run's state. */
export function buildReviewTools(deps: ReviewToolsDeps, state: ReviewState): ToolDefinition[] {
  const inReach = (skill: LearnedSkill) => skill.where.scope === "user" || deps.projects.some((p) => skill.where.scope === "project" && p.id === skill.where.projectId);
  /** A skill the review may read or change. */
  const readable = (name: string): LearnedSkill | { error: string } => {
    const skill = deps.store.getByName(name);
    if (!skill) return { error: `Unknown skill: ${name}` };
    if (!inReach(skill)) return { error: REVIEW_TOOL_ERRORS.outOfReach };
    return skill;
  };
  const current = (name: string, revision: number | null | undefined): LearnedSkill | { error: string } => {
    const skill = readable(name);
    if ("error" in skill) return skill;
    const read = state.readRevisions.get(skill.id);
    if (read === undefined) return { error: REVIEW_TOOL_ERRORS.notRead };
    if (read !== skill.revision || (revision != null && revision !== skill.revision)) return { error: REVIEW_TOOL_ERRORS.stale };
    return skill;
  };

  const readTranscript: ToolDefinition = {
    name: "read_transcript",
    description: "Read the full messages of a stretch of the reviewed work, by message number.",
    parameters: READ_TRANSCRIPT_SCHEMA,
    handler: async (input) => {
      const args = READ_TRANSCRIPT_SCHEMA.parse(input);
      const thread = given(args.thread)?.trim() ?? deps.threadId;
      if (thread !== deps.threadId && !deps.subagentThreadIds.includes(thread)) return { error: REVIEW_TOOL_ERRORS.notPart };
      const from = Math.max(1, args.from_seq);
      const to = Math.max(from, args.to_seq);
      const end = Math.min(to, from + TRANSCRIPT_MAX_MESSAGES - 1);
      const messages = deps.agentStore.getMessagesPage(thread, { fromSeq: from, beforeSeq: end + 1, limit: TRANSCRIPT_MAX_MESSAGES }).reverse();
      if (messages.length === 0) return { error: end < to ? REVIEW_TOOL_ERRORS.continues(end + 1) : REVIEW_TOOL_ERRORS.noMessages };
      const page = renderTranscript(messages, { resultChars: TRANSCRIPT_RESULT_CHARS, pageChars: TRANSCRIPT_PAGE_CHARS });
      const next = page.nextSeq ?? (end < to ? end + 1 : null);
      return next === null ? page.text : `${page.text}\n${REVIEW_TOOL_ERRORS.continues(next)}`;
    }
  };

  const read = buildReadFileTool(deps.readImages ? { images: deps.readImages } : {});
  const readFile: ToolDefinition = {
    ...read,
    handler: (input, ctx) => read.handler(input as Parameters<typeof read.handler>[0], { ...ctx, scope: deps.readScope })
  };

  /** Whether a staged change is for this call's skill: another call on it
   *  replaces that change. */
  const sameSkill = (staged: StagedChange, name: string): boolean => {
    if (staged.kind === "create") return staged.name === name;
    return deps.store.getByName(name)?.id === staged.skillId;
  };

  const skillTool: ToolDefinition = {
    name: SKILL_TOOL_NAME,
    description: SKILL_TOOL_DESCRIPTIONS.review,
    parameters: REVIEW_SKILL_PARAMS,
    handler: async (input) => {
      const args = REVIEW_SKILL_PARAMS.parse(input) as SkillToolArgs & { action: (typeof REVIEW_SKILL_ACTIONS)[number]; name: string };
      if (args.action === "read") {
        const skill = readable(args.name);
        if ("error" in skill) return skill;
        const refPath = given(args.path);
        if (refPath !== undefined) {
          const clean = cleanReferencePath(refPath);
          const ref = deps.store.reference(skill.id, clean);
          if (!ref) return { error: `Reference not found: ${skill.name}/references/${clean}` };
          return { name: skill.name, path: ref.path, revision: skill.revision, content: ref.content };
        }
        state.readRevisions.set(skill.id, skill.revision);
        const refs = deps.store.references(skill.id);
        return {
          name: skill.name, description: skill.description, scope: learnedSkillWhereText(skill, deps.projectName), status: skill.status,
          revision: skill.revision, ...(skill.archivedReason ? { archivedReason: skill.archivedReason } : {}), body: skill.body,
          ...(refs.length > 0 ? { references: refs.map((r) => ({ path: r.path, chars: r.content.length })) } : {})
        };
      }

      const reason = given(args.reason);
      if (!reason) return { error: REVIEW_TOOL_ERRORS.needs("reason") };
      if (state.staged && !sameSkill(state.staged, args.name)) return { error: REVIEW_TOOL_ERRORS.oneChange };
      const description = given(args.description);
      const body = given(args.body);
      const parsedRefs = parseReferencesArg(args.references);
      if ("error" in parsedRefs) return parsedRefs;
      const refPatch = parsedRefs.patch;

      if (args.action === "create") {
        const scope = given(args.scope)?.trim();
        if (!scope) return { error: REVIEW_TOOL_ERRORS.scope };
        const project = scope.toLowerCase() === "global" ? null : deps.projects.find((p) => p.name === scope || `project ${p.name}` === scope);
        if (project === undefined) return { error: REVIEW_TOOL_ERRORS.noProject(scope) };
        if (!description) return { error: REVIEW_TOOL_ERRORS.needs("description") };
        if (!body) return { error: REVIEW_TOOL_ERRORS.needs("body") };
        const invalid = deps.store.validate({ name: args.name, description, body, ...(refPatch ? { references: refPatch } : {}) }, new Set());
        if (invalid) return { error: invalid };
        if (body.length > REVIEW_REFUSED_PAST_CHARS) {
          state.refused.push({ name: args.name, action: "create", chars: body.length, before: null });
          return { error: REVIEW_TOOL_ERRORS.newTooLong(body.length) };
        }
        if (deps.fileSkillNames().has(args.name)) return { error: SKILL_MESSAGES.fileName };
        if (deps.store.getByName(args.name)) return { error: SKILL_MESSAGES.nameTaken };
        state.staged = {
          kind: "create",
          name: args.name,
          description,
          body,
          ...(refPatch ? { references: refPatch } : {}),
          where: project ? { scope: "project", projectId: project.id } : { scope: "user" },
          reason
        };
        return withAdvice({ name: args.name, action: "create" }, skillWriteAdvice(null, body, "staged"));
      }

      const existing = readable(args.name);
      if ("error" in existing) return existing;
      if (deps.isRecentlyReviewed?.(existing.id)) return { error: REVIEW_TOOL_ERRORS.recentlyReviewed };
      const skill = current(args.name, args.revision);
      if ("error" in skill) return skill;
      let fields: Extract<StagedChange, { kind: "change" }>["fields"];
      let outcome: "changed" | "restored" = "changed";
      if (args.action === "restore") {
        if (skill.status !== "archived") return { error: REVIEW_TOOL_ERRORS.notArchived };
        fields = {
          status: "available",
          change: "restore",
          ...(body ? { body } : {}),
          ...(description ? { description } : {}),
          ...(refPatch ? { references: refPatch } : {})
        };
        outcome = "restored";
      } else {
        if (skill.status === "archived") return { error: SKILL_TOOL_ERRORS.archived };
        if (args.action === "rewrite") {
          if (!body) return { error: REVIEW_TOOL_ERRORS.needs("body") };
          fields = { body, change: "rewrite", ...(description ? { description } : {}), ...(refPatch ? { references: refPatch } : {}) };
        } else {
          const wantsBodyPatch = given(args.old_text) !== undefined || given(args.new_text) !== undefined;
          let nextBody: string | undefined;
          if (wantsBodyPatch) {
            const out = patched(skill.body, args.old_text, args.new_text);
            if ("error" in out) return out;
            nextBody = out.body;
          } else if (!refPatch && description === undefined) {
            return { error: SKILL_TOOL_ERRORS.needs("old_text") };
          }
          fields = {
            ...(nextBody !== undefined ? { body: nextBody } : {}),
            ...(description ? { description } : {}),
            ...(refPatch ? { references: refPatch } : {}),
            change: "patch"
          };
        }
      }
      const existingRefPaths = new Set(deps.store.references(skill.id).map((r) => r.path));
      const invalid = deps.store.validate({
        ...(fields.body !== undefined ? { body: fields.body } : {}),
        ...(fields.description !== undefined ? { description: fields.description } : {}),
        ...(fields.references !== undefined ? { references: fields.references } : {})
      }, existingRefPaths);
      if (invalid) return { error: invalid };
      // Refused, any change already staged on this skill stays.
      if (fields.body !== undefined && fields.body.length > REVIEW_REFUSED_PAST_CHARS && fields.body.length > skill.body.length) {
        state.refused.push({ name: skill.name, action: args.action, chars: fields.body.length, before: skill.body.length });
        return { error: REVIEW_TOOL_ERRORS.tooLong(fields.body.length, skill.body.length) };
      }
      state.staged = { kind: "change", skillId: skill.id, baseRevision: skill.revision, fields, outcome, reason };
      const advice = fields.body !== undefined ? skillWriteAdvice(skill.body, fields.body, "staged") : [];
      return withAdvice({ name: skill.name, action: args.action }, advice);
    }
  };

  const finish: ToolDefinition = {
    name: "finish",
    description: "End the review with its outcome and one sentence on why.",
    parameters: FINISH_SCHEMA,
    handler: async (input) => {
      const { reason } = FINISH_SCHEMA.parse(input);
      state.finished = { reason };
      return { ok: true };
    }
  };

  return [readTranscript, readFile, ...deps.lookupTools, skillTool, finish];
}

/** What the run did, from its staged change. */
export function outcomeOf(state: ReviewState): ReviewOutcome {
  if (!state.staged) return "none";
  return state.staged.kind === "create" ? "created" : state.staged.outcome;
}

const LOOKUPS = new Set(["memory", "chat_history"]);

/**
 * What a review looks up, reading only: memories and the chat history, as the
 * agents read them. Its memory search covers every project: a preference that
 * bears on a kind of work can sit in another project than the one the work
 * ran in, so the search is never narrowed to one.
 */
export function reviewLookupTools(input: { memoryTools: readonly ToolDefinition[]; historyTools: readonly ToolDefinition[] }): ToolDefinition[] {
  return [...input.memoryTools, ...input.historyTools].flatMap((tool): ToolDefinition[] => {
    if (!LOOKUPS.has(tool.name)) return [];
    if (tool.name !== "memory") return [tool];
    return [{
      ...tool,
      description: READONLY_MEMORY_DESCRIPTION,
      parameters: reviewMemoryParams,
      handler: (args, ctx) => {
        const record = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
        const action = record.action;
        if (action !== "search" && action !== "read") {
          throw new Error(`action "${typeof action === "string" ? action : "(none)"}" is not permitted for skill review memory lookup`);
        }
        if (action === "search") {
          const { project: _ignored, ...rest } = record;
          return tool.handler(rest as never, ctx);
        }
        return tool.handler(record as never, ctx);
      }
    }];
  });
}
