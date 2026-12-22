import { z } from "zod";

export const MAX_LINES = 2000;

export const params = z.object({
  path: z.string().describe("Absolute path of the text file or supported image to read."),
  offset: z.number().int().positive().nullable().optional().describe("1-based starting line number (default 1)."),
  limit: z.number().int().positive().max(MAX_LINES).nullable().optional().describe(`Max lines to return (1-${MAX_LINES}).`)
});
