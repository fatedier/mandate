import { z } from "zod";

const WORKER_MODES = [
  "new-branch-new-worktree",
  "existing-branch-new-worktree",
  "shared-cwd",
  "existing-branch-existing-worktree"
] as const;

const WORKER_NAME_DESCRIPTION =
  "For create: short human-readable phrase with normal spacing/capitalisation (e.g. 'Checkout retry refactor', never a slug; tmux window name is derived automatically).";

const READ_FIELDS = {
  projectId: z.string().nullable().optional().describe("For list (optional filter) or create (required): project id."),
  workerId: z.string().nullable().optional().describe("For status, read, plan, archive, or restore: worker id (from list)."),
  limit: z.number().int().positive().max(50).nullable().optional().describe("For read: max active messages to read (default 10, max 50)."),
  includeHistory: z.boolean().nullable().optional().describe("For plan: list older completed steps and earlier goals too.")
};

/** One tool with an action. Every field but the action is optional, and a
 *  blank counts as not given: a model fills the fields it does not mean. */
export const workersParams = z.object({
  action: z.enum(["list", "status", "read", "plan", "create", "archive", "restore"]),
  ...READ_FIELDS,
  name: z.string().nullable().optional().describe(WORKER_NAME_DESCRIPTION),
  mode: z.enum(WORKER_MODES).nullable().optional().describe("For create (required) or restore (optional): workspace mode."),
  branch: z.string().nullable().optional().describe("For create (required for all 3 git modes; omitted for shared-cwd) or restore: git branch name."),
  baseRef: z.string().nullable().optional().describe("For create (new-branch-new-worktree) or restore: base branch, tag, or commit to branch from."),
  worktreePath: z.string().nullable().optional().describe("For create (required for existing-branch-existing-worktree; ignored by new-worktree modes) or restore: existing git worktree path."),
  tmuxWindowName: z.string().nullable().optional().describe("For restore: override tmux window name to avoid conflicts."),
  removeWorktree: z.boolean().nullable().optional().describe("For archive: remove git worktree (defaults true for app-created, false for adopted)."),
  forceRemoveWorktree: z.boolean().nullable().optional().describe("For archive: force-remove a dirty git worktree."),
  deleteBranch: z.boolean().nullable().optional().describe("For archive: delete git branch (defaults true for app-created, false for adopted)."),
  forceDeleteBranch: z.boolean().nullable().optional().describe("For archive: force-delete an unmerged git branch."),
  confirmedByUser: z.boolean().nullable().optional().describe("For archive: bypass safety check per archive rules above.")
});

/** Read-only subset (`list`, `status`, `read`, `plan`) for the personal agent and other read-only scopes. */
export const readOnlyWorkersParams = z.object({
  action: z.enum(["list", "status", "read", "plan"]),
  projectId: z.string().nullable().optional().describe("For list (optional filter): project id."),
  workerId: z.string().nullable().optional().describe("For status, read, or plan: worker id (from list)."),
  limit: READ_FIELDS.limit,
  includeHistory: READ_FIELDS.includeHistory
});
