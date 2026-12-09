import { z } from "zod";

const WORKER_MODES = [
  "new-branch-new-worktree",
  "existing-branch-new-worktree",
  "shared-cwd",
  "existing-branch-existing-worktree"
] as const;

const WORKER_NAME_DESCRIPTION =
  "For create: user-facing name, written the way a person would write it — a short phrase, "
  + "normal capitalisation and spaces. It is what the sidebar and the project "
  + "cards show, and it is the only place a human reads this worker's identity. "
  + "Do NOT slugify it: 'Continue the checkout retry refactor', not "
  + "'continue-checkout-retry-refactor'. The machine-readable form is "
  + "derived from this automatically for the tmux window; the git branch is a "
  + "separate parameter. Neither one needs you to pre-flatten the name.";

const READ_FIELDS = {
  projectId: z.string().nullable().optional().describe("For list (optional filter) or create (required): project id."),
  workerId: z.string().nullable().optional().describe("For status, read, archive, or restore: worker id (from list)."),
  limit: z.number().int().positive().max(50).nullable().optional().describe("For read: max active messages to read (default 10, max 50).")
};

/** One tool with an action. Every field but the action is optional, and a
 *  blank counts as not given: a model fills the fields it does not mean. */
export const workersParams = z.object({
  action: z.enum(["list", "status", "read", "create", "archive", "restore"]),
  ...READ_FIELDS,
  name: z.string().nullable().optional().describe(WORKER_NAME_DESCRIPTION),
  mode: z.enum(WORKER_MODES).nullable().optional().describe("For create (required) or restore (optional): workspace mode."),
  branch: z.string().nullable().optional().describe("For create or restore: git branch name."),
  baseRef: z.string().nullable().optional().describe("For create or restore: base branch, tag, or commit to branch from."),
  worktreePath: z.string().nullable().optional().describe("For create or restore: existing or target git worktree path."),
  tmuxWindowName: z.string().nullable().optional().describe("For restore: override tmux window name to avoid conflicts."),
  removeWorktree: z.boolean().nullable().optional().describe("For archive: remove the worker's git worktree."),
  forceRemoveWorktree: z.boolean().nullable().optional().describe("For archive: force-remove a dirty git worktree."),
  deleteBranch: z.boolean().nullable().optional().describe("For archive: delete the worker's git branch."),
  forceDeleteBranch: z.boolean().nullable().optional().describe("For archive: force-delete an unmerged git branch."),
  confirmedByUser: z.boolean().nullable().optional().describe(
    "For archive: set only after the user said, in this thread, to archive despite the findings the previous call returned."
  )
});

/** Read-only subset (`list`, `status`, `read`) for the personal agent and other read-only scopes. */
export const readOnlyWorkersParams = z.object({
  action: z.enum(["list", "status", "read"]),
  projectId: z.string().nullable().optional().describe("For list (optional filter): project id."),
  workerId: z.string().nullable().optional().describe("For status or read: worker id (from list)."),
  limit: READ_FIELDS.limit
});
