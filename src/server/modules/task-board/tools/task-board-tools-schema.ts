import { z } from "zod";

/** The statuses in the agent's words (task-text's TASK_STATUS_WORD): backlog,
 *  done and cancelled only on the user's word, which its prompt and the tool's
 *  text say. */
export const AGENT_STATUS_WORDS = ["backlog", "todo", "in progress", "in review", "done", "cancelled"] as const;

/** One tool with an action: a later capability is one more action. Every
 *  field but the action is optional, and a blank counts as not given: a
 *  model fills the fields it does not mean. */
export const taskBoardParams = z.object({
  action: z.enum(["list", "read", "create", "edit", "set_status", "write_result", "comment", "delete_comment", "link_thread", "unlink_thread", "add_label", "remove_label"]),
  taskId: z.string().nullable().optional().describe("Required except list/create."),
  includeClosed: z.boolean().nullable().optional().describe("List: include backlog/done/cancelled (default false)."),
  title: z.string().nullable().optional().describe("Create (required) / edit: title."),
  description: z.string().nullable().optional().describe("Create / edit: description (blank ignored on edit)."),
  dueDate: z.string().nullable().optional().describe("Create / edit: `YYYY-MM-DD`."),
  dueTime: z.string().nullable().optional().describe("Create / edit: 24h `HH:MM` (requires `dueDate`)."),
  clearDue: z.boolean().nullable().optional().describe("Edit: clear due date/time."),
  status: z.enum([...AGENT_STATUS_WORDS, ""]).nullable().optional().describe("Create (`todo` default / `in progress`) or set_status (required)."),
  note: z.string().nullable().optional().describe("Set_status (required): one-line reason."),
  result: z.string().nullable().optional().describe("Write_result (required): Markdown result."),
  text: z.string().nullable().optional().describe("Comment (required): text."),
  commentId: z.string().nullable().optional().describe("Delete_comment (required): own plain comment id."),
  threadId: z.string().nullable().optional().describe("Link/unlink_thread (required): manager thread id."),
  label: z.string().nullable().optional().describe("Add/remove_label (required): label name.")
});
