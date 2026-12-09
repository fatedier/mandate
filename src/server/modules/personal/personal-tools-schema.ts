import { z } from "zod";

/** A tool that takes nothing. */
export const noParams = z.object({}).strict();

export const messageWorkerParams = z.object({
  workerId: z.string().min(1).describe("The worker's id, from workers (list)."),
  text: z.string().trim().min(1).max(20_000).describe("What to tell the worker, written for it. Put the user's own words in quotation marks.")
});

export const awaitStopParams = z.object({
  threadId: z.string().nullable().optional().describe("An open thread from threads (list)."),
  workerId: z.string().nullable().optional().describe("A worker's id, from workers (list).")
});

/** One tool for the personal agent's thread operations. Every field besides
 *  `action` is optional/nullable because a model often fills fields it does
 *  not mean; per-action checks run in the handler. */
export const threadsParams = z.object({
  action: z.enum(["list", "read", "send", "rename", "label", "archive"]),
  archived: z.boolean().nullable().optional().describe("true lists archived threads instead of open ones (for list)."),
  threadId: z.string().nullable().optional().describe("A thread id from threads (list)."),
  limit: z.number().int().min(1).max(50).nullable().optional().describe("Rows to return for read (default 10, max 50)."),
  newThreadTitle: z.string().max(80).nullable().optional().describe("Short title, 1-80 characters on one line, to open a new thread (for send)."),
  text: z.string().max(20_000).nullable().optional().describe("Message to send (for send). Put the user's own words in quotation marks; add no requirements of your own."),
  answers: z.string().nullable().optional().describe("Question id (q_…) asked by that thread's manager (for send); omit for anything else."),
  taskId: z.string().nullable().optional().describe("Optional task id to link the thread to (for send)."),
  title: z.string().nullable().optional().describe("New title, 1-80 characters on one line (for rename)."),
  label: z.string().nullable().optional().describe("Label text, at most 40 characters (for label)."),
  remove: z.boolean().nullable().optional().describe("true removes the label instead of adding it (for label)."),
  confirmedByUser: z.boolean().nullable().optional().describe("true only after the user confirmed archiving despite dirty/unmerged workers (for archive).")
});
