import { z } from "zod";

export const editItemSchema = z.object({
  oldString: z.string().describe("Exact substring to replace (must exist in original file; unique unless replaceAll is true)."),
  newString: z.string().describe("Replacement text (must differ from oldString)."),
  replaceAll: z.boolean().nullable().optional().describe("Replace every occurrence of oldString (default false).")
});

export const params = z.object({
  path: z.string().describe("Absolute path of the file to edit (must have been read first)."),
  oldString: z.string().nullable().optional().describe("Single-edit mode: exact substring to replace."),
  newString: z.string().nullable().optional().describe("Single-edit mode: replacement text (must differ from oldString)."),
  replaceAll: z.boolean().nullable().optional().describe("Single-edit mode: replace all occurrences (default false)."),
  edits: z.array(editItemSchema).nullable().optional().describe("Batch mode: non-empty list of non-overlapping edits applied atomically (do not combine with single-edit fields).")
});

export type EditItemInput = z.infer<typeof editItemSchema>;
export type EditFileInput = z.infer<typeof params>;
