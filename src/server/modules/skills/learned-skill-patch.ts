import { createPatch, OMIT_HEADERS } from "diff";
import type { LearnedSkillReferencePatchDto } from "../../../shared/api-contracts.js";
import type { LearnedSkillReference } from "./learned-skill-store.js";

/** Diffing gives up past this edit distance (in lines) or time: a revision
 *  that rewrote a long skill whole is shown as its text, not as a patch,
 *  rather than block the server. */
const PATCH_MAX_EDIT_LENGTH = 2_000;
const PATCH_TIMEOUT_MS = 200;

/** A revision's change against the one before, as unified hunks (no file
 *  headers); null when it could not be worked out within the limits. */
export function revisionPatch(before: string, after: string): string | null {
  const patch = createPatch("skill", withNewline(before), withNewline(after), undefined, undefined, {
    context: 3,
    maxEditLength: PATCH_MAX_EDIT_LENGTH,
    timeout: PATCH_TIMEOUT_MS,
    headerOptions: OMIT_HEADERS
  });
  return patch ?? null;
}

/** Reference additions, modifications, and removals between two revisions. */
export function referencePatches(
  before: readonly LearnedSkillReference[],
  after: readonly LearnedSkillReference[]
): LearnedSkillReferencePatchDto[] {
  const prevByPath = new Map(before.map((r) => [r.path, r.content]));
  const nextByPath = new Map(after.map((r) => [r.path, r.content]));
  const paths = [...new Set([...prevByPath.keys(), ...nextByPath.keys()])].sort((a, b) => a.localeCompare(b));
  const out: LearnedSkillReferencePatchDto[] = [];
  for (const refPath of paths) {
    const prev = prevByPath.get(refPath);
    const next = nextByPath.get(refPath);
    if (prev === undefined && next !== undefined) {
      out.push({ path: refPath, status: "added", patch: null, content: next });
    } else if (prev !== undefined && next === undefined) {
      out.push({ path: refPath, status: "removed", patch: null, content: prev });
    } else if (prev !== undefined && next !== undefined && prev !== next) {
      out.push({ path: refPath, status: "changed", patch: revisionPatch(prev, next), content: next });
    }
  }
  return out;
}

/** A body without its final newline still ends its last line, so it is not
 *  shown as changed for that alone. */
const withNewline = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);
