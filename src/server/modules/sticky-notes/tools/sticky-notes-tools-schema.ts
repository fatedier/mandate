import { z } from "zod";
import { STICKY_NOTE_KINDS } from "../../../../shared/api/sticky-notes.js";

/** One tool with an action. Every field but the action is optional, and a
 *  blank counts as not given: a model fills the fields it does not mean. */
export const stickyNotesParams = z.object({
  action: z.enum(["add", "update", "remove"]),
  noteId: z.string().nullable().optional().describe("Update/remove (required): note id (from add or runtime context)."),
  title: z.string().nullable().optional().describe("Add (required) / update: one line (<=120 chars) in user's language."),
  body: z.string().nullable().optional().describe("Add (required) / update: concise Markdown (<=800 chars)."),
  kind: z.enum([...STICKY_NOTE_KINDS, ""]).nullable().optional().describe("Add (required) / update: alert | check | fyi | later."),
  threadId: z.string().nullable().optional().describe("Optional manager thread id (takes precedence over `taskId`)."),
  taskId: z.string().nullable().optional().describe("Optional task id."),
  reason: z.string().nullable().optional().describe("Remove (required): brief user-visible reason (<=200 chars).")
});
