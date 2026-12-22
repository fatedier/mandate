import { z } from "zod";

export const params = z.object({
  url: z.string().describe("The page to read."),
  offset: z.number().int().min(0).nullable().optional()
    .describe("0-based character offset to start reading from (default 0). Pass the offset the previous call gave to read on.")
});
