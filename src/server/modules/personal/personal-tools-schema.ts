import { z } from "zod";

/** One tool for the personal agent's thread operations. Every field besides
 *  `action` is optional/nullable because a model often fills fields it does
 *  not mean; per-action checks run in the handler. */
export const threadsParams = z.object({
  action: z.enum(["list", "read", "send", "rename", "label", "set_long_lived", "archive", "await_stop"]),
  archived: z.boolean().nullable().optional().describe("List: archived threads."),
  threadId: z.string().nullable().optional().describe("Thread id from list."),
  limit: z.number().int().min(1).max(50).nullable().optional().describe("Read: rows (default 10, max 50)."),
  newThreadTitle: z.string().max(80).nullable().optional().describe("Send: new thread title (1-80 chars)."),
  text: z.string().max(20_000).nullable().optional().describe("Send: message (quote user's words; no unasked requirements)."),
  answers: z.string().nullable().optional().describe("Send: manager question id (`q_…`)."),
  taskId: z.string().nullable().optional().describe("Send: task id to link."),
  title: z.string().nullable().optional().describe("Rename: new title (1-80 chars)."),
  label: z.string().nullable().optional().describe("Label: text (<=40 chars)."),
  remove: z.boolean().nullable().optional().describe("Label: true removes."),
  longLived: z.boolean().nullable().optional().describe("Set_long_lived (required) or send with newThreadTitle."),
  confirmedByUser: z.boolean().nullable().optional().describe("Archive: confirm long-lived or bypass prior refusal findings."),
  forceDeleteBranches: z.boolean().nullable().optional().describe("Archive with confirmedByUser: force-delete confirmed workers' local branches.")
});
