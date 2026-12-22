import { z } from "zod";

export const readParams = z.object({
  threadId: z.string().min(1).describe("Manager thread id (`thr_…`, open or archived)."),
  limit: z.number().int().positive().max(50).nullable().optional().describe("Max visible rows to return (default 10, max 50).")
});
