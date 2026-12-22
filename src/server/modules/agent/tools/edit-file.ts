import * as path from "node:path";
import type { ToolDefinition } from "../tool-registry.js";
import { assertWriteInScope, type AgentScope } from "../tool-scope.js";
import { hasThreadReadFile } from "./read-file.js";
import { fileLineChanges, lineChangesClause } from "./line-changes.js";
import {
  nodeTextFileSystem,
  type TextFileSystem
} from "../../../platform/fs/text-file-system.js";
import type { LineChanges } from "../../../../shared/line-diff.js";
import { params, type EditFileInput } from "./edit-file-schema.js";
import { applyFileEdits, normalizeEditItems } from "./apply-file-edits.js";
export { applyFileEdits, normalizeEditItems };
type Result = string;

export function buildEditFileTool(
  deps: { fileSystem?: TextFileSystem } = {}
): ToolDefinition<EditFileInput, Result> {
  const fileSystem = deps.fileSystem ?? nodeTextFileSystem;
  return {
    name: "edit",
    description:
      "Perform exact string replacements in a UTF-8 file inside the current scope. " +
      "The path must be absolute. You must call read on that exact path before editing. " +
      "Do not include read line-number prefixes in oldString or newString. " +
      "For one edit, pass oldString and newString (with optional replaceAll). " +
      "For multiple disjoint edits in the same file, pass edits: [{ oldString, newString, replaceAll? }] in one call instead of calling edit repeatedly. " +
      "Each oldString is matched against the original file before any edit is applied (edits must not overlap) and must be unique unless replaceAll is true; if any edit fails, nothing is written and every failing edit is reported.",
    parameters: params,
    handler: async (input, ctx) => {
      const abs = resolveScopedAbsolutePath(input.path, ctx.scope);
      if (!hasThreadReadFile(ctx.threadId, abs)) {
        throw new Error(`read must be called before editing file: ${abs}`);
      }
      const { items, isBatch } = normalizeEditItems(input);

      let original: string;
      try { original = fileSystem.readText(abs); }
      catch (err) { throw new Error((err as Error).message); }

      const { updated, replacements } = applyFileEdits(original, items, { batch: isBatch });
      try {
        fileSystem.writeText(abs, updated);
        return editSummary(abs, replacements, fileLineChanges(original, updated));
      } catch (err) {
        throw new Error((err as Error).message);
      }
    }
  };
}

export const editFileTool = buildEditFileTool();

/** The result text, which the chat also reads (tool-details/parse.ts
 *  editResult): `Updated <path> (N replacements, +A -D lines).`, the lines
 *  counted over the whole file — an edit's own old and new text cannot say
 *  what it did to the lines around it — and left out when too large to
 *  count. */
export function editSummary(filePath: string, matches: number, changes: LineChanges | null): string {
  return `Updated ${filePath} (${matches} replacement${matches === 1 ? "" : "s"}${lineChangesClause(changes)}).`;
}

function resolveScopedAbsolutePath(
  targetPath: string,
  scope: AgentScope
): string {
  if (!path.isAbsolute(targetPath)) throw new Error(`path must be absolute for edit: ${targetPath}`);
  return assertWriteInScope(targetPath, scope);
}
