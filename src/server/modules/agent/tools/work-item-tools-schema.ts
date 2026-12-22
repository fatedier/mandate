import { z } from "zod";

export const dismissParams = z.object({
  id: z.string().min(1).describe("Work item id (from runtime state; not workerId)."),
  reason: z.string().nullable().optional().describe("Optional brief note explaining why the open questions are being cleared.")
});
