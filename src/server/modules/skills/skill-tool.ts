import type { z } from "zod";
import * as fs from "node:fs";
import type { ToolDefinition } from "../agent/tool-registry.js";
import type { SkillRegistry } from "./skill-registry.js";
import type { SkillScope } from "./skill-frontmatter.js";
import type { ChangeResult, LearnedSkill, LearnedSkillReferencePatch } from "./learned-skill-store.js";
import { SKILL_TOOL_NAME } from "./skill-shared.js";
import { learnedSkillWhereText } from "./learned-skill-lines.js";
import { skillChangeNotice } from "./learned-skill-notices.js";
import { skillWriteAdvice } from "./skill-write-advice.js";
import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import skillReminderPromptPath from "./prompts/system-reminder.md" with { type: "file" };
import { errorText } from "../../../shared/error-text.js";
import {
  AGENT_SKILL_PARAMS,
  SKILL_TOOL_DESCRIPTIONS,
  WORKER_SKILL_PARAMS,
  type SkillToolArgs
} from "./skill-tool-schema.js";

const MAX_REFERENCE_BYTES = 256 * 1024;
const REQUESTED = "Requested. The user will be told if a skill is written or changed.";

type SkillResult =
  | string
  | { name: string; revision: number; status: string; scope: string; advice?: string[] }
  | { error: string };

/** Every writer's refusals, shared by agents, review, and tidy. */
export const SKILL_TOOL_ERRORS = {
  notLoaded: "Load the skill with `skill` (`action: \"read\"`) first; you can only edit a skill you loaded in this conversation.",
  stale: "The skill changed since you loaded it. Load it again.",
  passage: "The passage was not found in the skill, or it occurs more than once.",
  archived: "This skill is archived: restore it first.",
  noProject: (scope: string) => `There is no project named ${scope}.`,
  file: "This skill is a file the user maintains. Tell the user what should change.",
  needs: (field: string) => `Give \`${field}\`.`,
  duplicateReference: (path: string) => `Duplicate reference path in one call: ${path}`
} as const;

/** A blank or null the model filled in for a field it had no value for. */
export const given = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/** How many times `part` occurs in `text`, counting overlaps. */
export function occurrences(text: string, part: string): number {
  let count = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) count += 1;
  return count;
}

/** A patch's text: `old_text` replaced once by `new_text`; an empty
 *  replacement deletes the passage, a missing one is a mistake. */
export function patched(
  body: string,
  oldText: string | null | undefined,
  newText: string | null | undefined
): { body: string } | { error: string } {
  const passage = given(oldText);
  if (passage === undefined) return { error: SKILL_TOOL_ERRORS.needs("old_text") };
  if (newText == null) return { error: SKILL_TOOL_ERRORS.needs("new_text") };
  if (occurrences(body, passage) !== 1) return { error: SKILL_TOOL_ERRORS.passage };
  return { body: body.replace(passage, () => newText) };
}

/** Convert schema-safe `[{ path, content }]` array into a reference patch map. */
export function parseReferencesArg(
  entries: ReadonlyArray<{ path: string; content: string | null }> | null | undefined
): { patch: LearnedSkillReferencePatch | undefined } | { error: string } {
  if (!entries || entries.length === 0) return { patch: undefined };
  const patch: LearnedSkillReferencePatch = {};
  for (const entry of entries) {
    const refPath = entry.path.trim();
    if (Object.hasOwn(patch, refPath)) return { error: SKILL_TOOL_ERRORS.duplicateReference(refPath) };
    patch[refPath] = entry.content;
  }
  return { patch };
}

/** Normalize a reference path argument, stripping an optional `references/` prefix. */
export function cleanReferencePath(relpath: string): string {
  const trimmed = relpath.trim();
  return trimmed.startsWith("references/") ? trimmed.slice("references/".length) : trimmed;
}

/**
 * Wrap a loaded skill body in a system-reminder tag so the model recognises
 * it as authoritative instructions for the current task.
 */
function wrapAsSystemReminder(name: string, body: string): string {
  return renderPromptFile(skillReminderPromptPath, {
    skillName: name,
    skillBody: body.trim()
  }).trimEnd();
}

function readFileReference(entry: NonNullable<ReturnType<SkillRegistry["getEntry"]>>, name: string, relpath: string): string | { error: string } {
  const cleaned = cleanReferencePath(relpath);
  const resolved = entry.resolveReference(cleaned);
  if (!resolved) return { error: `Reference not found: ${name}/references/${cleaned}` };
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    return { error: `Could not read reference: ${errorText(err)}` };
  }
  if (raw.length > MAX_REFERENCE_BYTES) {
    return { error: `Reference too large (${raw.length} bytes, max ${MAX_REFERENCE_BYTES}). Split into smaller files.` };
  }
  return raw;
}

function answer(skill: LearnedSkill, projectName: (id: string) => string | null): Extract<SkillResult, { revision: number }> {
  return { name: skill.name, revision: skill.revision, status: skill.status, scope: learnedSkillWhereText(skill, projectName) };
}

/**
 * Wraps a `skill` tool with the narrowed read-only schema and runtime guard so
 * subagents can load skills and references visible to their parent without
 * modifying learned skills or requesting reviews.
 */
export function wrapReadOnlySkillTool(tool: ToolDefinition): ToolDefinition {
  return {
    name: SKILL_TOOL_NAME,
    description: SKILL_TOOL_DESCRIPTIONS.worker,
    parameters: WORKER_SKILL_PARAMS as z.ZodType<unknown>,
    handler: async (args, ctx) => {
      const action = args && typeof args === "object" ? (args as { action?: unknown }).action : undefined;
      if (action !== "read") {
        throw new Error(`action "${typeof action === "string" ? action : "(none)"}" is not permitted for read-only skill access`);
      }
      return tool.handler(args as never, ctx);
    }
  };
}

/**
 * Unified `skill` tool:
 * - Workers and managers get `action: "read"` (load skill body or one of its `references/`).
 * - The personal agent gets `read` plus learned-skill management
 *   (`patch`, `rewrite`, `revert`, `archive`, `restore`, `move`) and `review`.
 */
export function buildSkillTool(
  registry: SkillRegistry,
  scope: SkillScope
): ToolDefinition<SkillToolArgs, SkillResult> {
  const canManage = scope === "personal";
  return {
    name: SKILL_TOOL_NAME,
    description: canManage ? SKILL_TOOL_DESCRIPTIONS.agent : SKILL_TOOL_DESCRIPTIONS.worker,
    parameters: (canManage ? AGENT_SKILL_PARAMS : WORKER_SKILL_PARAMS) as z.ZodType<SkillToolArgs>,
    handler: async (rawArgs, ctx) => {
      const args = rawArgs as SkillToolArgs;

      if (!canManage && args.action !== "read") {
        throw new Error(`action "${args.action}" is not permitted for read-only skill access`);
      }

      if (args.action === "read") {
        const name = given(args.name);
        if (!name) return { error: SKILL_TOOL_ERRORS.needs("name") };
        const projectId = ctx.project?.id ?? ctx.worker?.projectId ?? null;
        const refPath = given(args.path);
        if (refPath !== undefined) {
          const entry = registry.getEntry(name, scope);
          if (entry) return readFileReference(entry, name, refPath);
          const learned = registry.loadLearnedReference(name, refPath, scope, { threadId: ctx.threadId, projectId });
          if (learned?.kind === "loaded") return learned.text;
          if (learned?.kind === "archived") return { error: learned.text };
          if (learned?.kind === "not_found") return { error: `Reference not found: ${name}/references/${learned.path}` };
          return { error: `Unknown skill: ${name}` };
        }
        const body = await registry.loadBody(name, scope);
        if (body !== null) return wrapAsSystemReminder(name, body);
        const learned = registry.loadLearned(name, scope, { threadId: ctx.threadId, projectId });
        if (learned?.kind === "loaded") return wrapAsSystemReminder(name, learned.text);
        if (learned?.kind === "archived") return { error: learned.text };
        return { error: `Unknown skill: ${name}` };
      }

      if (args.action === "review") {
        const focus = given(args.focus)?.trim();
        if (!focus) return { error: SKILL_TOOL_ERRORS.needs("focus") };
        const source = registry.learnedSource;
        const threadArg = given(args.thread)?.trim();
        const target = source?.reviewTarget?.(ctx.threadId, threadArg);
        if (!source || !target) return { error: `There is no conversation ${threadArg || ctx.threadId} you can ask a review of.` };
        source.store.requestReview({ threadId: target.threadId, requestedBy: ctx.threadId, focus, fromSeq: target.fromSeq, toSeq: target.toSeq });
        source.reviewRequested?.();
        return REQUESTED;
      }

      const name = given(args.name);
      if (!name) return { error: SKILL_TOOL_ERRORS.needs("name") };
      const reason = given(args.reason);
      if (!reason) return { error: SKILL_TOOL_ERRORS.needs("reason") };

      const source = registry.learnedSource;
      if (registry.listAll().some((entry) => entry.name === name)) return { error: SKILL_TOOL_ERRORS.file };
      const skill = source?.store.getByName(name) ?? null;
      if (!source || !skill) return { error: `Unknown skill: ${name}` };
      const by = { by: "agent" as const, threadId: ctx.threadId, reason };
      const parsedRefs = parseReferencesArg(args.references);
      if ("error" in parsedRefs) return parsedRefs;
      const refPatch = parsedRefs.patch;

      let result: ChangeResult;
      let archivedNotices: LearnedSkill[] = [];
      let written: string | null = null;

      switch (args.action) {
        case "patch":
        case "rewrite": {
          if (skill.status === "archived") return { error: SKILL_TOOL_ERRORS.archived };
          const loaded = registry.loadedRevision(ctx.threadId, skill.id);
          if (loaded === null) return { error: SKILL_TOOL_ERRORS.notLoaded };
          if (loaded !== skill.revision || (args.revision != null && args.revision !== skill.revision)) return { error: SKILL_TOOL_ERRORS.stale };
          const description = given(args.description);
          let nextBody: string | undefined;
          if (args.action === "patch") {
            const wantsBodyPatch = given(args.old_text) !== undefined || given(args.new_text) !== undefined;
            if (wantsBodyPatch) {
              const out = patched(skill.body, args.old_text, args.new_text);
              if ("error" in out) return out;
              nextBody = out.body;
            } else if (!refPatch && description === undefined) {
              return { error: SKILL_TOOL_ERRORS.needs("old_text") };
            }
          } else {
            const body = given(args.body);
            if (body === undefined) return { error: SKILL_TOOL_ERRORS.needs("body") };
            nextBody = body;
          }
          result = source.store.change(skill.id, skill.revision, {
            ...by,
            ...(nextBody !== undefined ? { body: nextBody } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(refPatch !== undefined ? { references: refPatch } : {}),
            change: args.action
          });
          if (nextBody !== undefined) written = nextBody;
          if (result.ok) registry.noteLoaded(ctx.threadId, result.skill.id, result.skill.revision);
          break;
        }
        case "revert": {
          const toRevision = args.to_revision != null && args.to_revision > 0 ? args.to_revision : undefined;
          const reverted = source.store.revert(skill.id, { ...by, toRevision });
          result = reverted;
          if (reverted.ok) archivedNotices = reverted.archived;
          break;
        }
        case "archive":
          if (skill.status === "archived") return answer(skill, source.projectName);
          result = source.store.change(skill.id, skill.revision, { ...by, status: "archived", archivedReason: reason, change: "archive" });
          if (result.ok) archivedNotices = [result.skill];
          break;
        case "restore": {
          if (skill.status === "available") return answer(skill, source.projectName);
          const body = given(args.body);
          if (body !== undefined || refPatch !== undefined) {
            const loaded = registry.loadedRevision(ctx.threadId, skill.id);
            if (loaded === null) return { error: SKILL_TOOL_ERRORS.notLoaded };
            if (loaded !== skill.revision || (args.revision != null && args.revision !== skill.revision)) return { error: SKILL_TOOL_ERRORS.stale };
          }
          result = source.store.change(skill.id, skill.revision, {
            ...by,
            status: "available",
            change: "restore",
            ...(body !== undefined ? { body } : {}),
            ...(refPatch !== undefined ? { references: refPatch } : {}),
            description: given(args.description)
          });
          if (body !== undefined) written = body;
          break;
        }
        case "move": {
          const targetScope = given(args.scope)?.trim();
          if (!targetScope) return { error: SKILL_TOOL_ERRORS.needs("scope") };
          const where = targetScope.toLowerCase() === "global" ? { scope: "user" as const } : (() => {
            const projectId = source.projectIdByName(targetScope);
            return projectId ? { scope: "project" as const, projectId } : null;
          })();
          if (!where) return { error: SKILL_TOOL_ERRORS.noProject(targetScope) };
          result = source.store.change(skill.id, skill.revision, { ...by, where, change: "move" });
          break;
        }
        default:
          return { error: `Unsupported skill action: ${args.action}` };
      }

      if (!result.ok) return { error: result.message };
      for (const archived of archivedNotices) {
        source.notify?.(skillChangeNotice("archived", archived, reason));
      }
      const advice = written === null ? [] : skillWriteAdvice(skill.body, written, "saved");
      return { ...answer(result.skill, source.projectName), ...(advice.length > 0 ? { advice } : {}) };
    }
  };
}
