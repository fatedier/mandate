import { z } from "zod";

/** One tool with an action. Every field but the action is optional, and a
 *  blank counts as not given: a model fills the fields it does not mean. */
export const projectsParams = z.object({
  action: z.enum(["list", "create", "archive"]),
  name: z.string().nullable().optional().describe("For create: display name for the new project."),
  workingDir: z.string().nullable().optional().describe("For create: existing absolute local directory path (~ is expanded; directory is not created automatically)."),
  projectId: z.string().nullable().optional().describe("For archive: id of the project to archive (from list)."),
  killTmux: z.boolean().nullable().optional().describe("For archive: also kill the project's tmux session (default false).")
});

/** Read-only subset (`list`) for manager threads. */
export const readOnlyProjectsParams = z.object({
  action: z.enum(["list"])
});
