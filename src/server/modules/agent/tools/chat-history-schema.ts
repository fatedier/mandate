import { z } from "zod";

export const timeRangeParams = z.object({
  preset: z.enum(["last7d", "last30d", "last90d", "projectLifetime", "all"]).nullable().optional(),
  since: z.string().nullable().optional(),
  until: z.string().nullable().optional()
}).nullable().optional();

const COMMON_FIELDS = {
  action: z.enum(["search", "read"]),
  query: z.string().nullable().optional().describe(
    "For search (required, min 2 chars): search query over historical agent chat messages."
  ),
  timeRange: timeRangeParams.describe(
    "For search: time range. Defaults to { preset: 'last90d' }."
  ),
  includeArchived: z.boolean().nullable().optional().describe(
    "For search: include archived project/worker/thread history. Defaults false."
  ),
  includeOwnThread: z.boolean().nullable().optional().describe(
    "For search: include your own thread. Defaults false."
  ),
  limit: z.number().int().positive().max(10).nullable().optional().describe(
    "For search: max thread results. Default 5, max 10."
  ),
  snippetsPerThread: z.number().int().positive().max(5).nullable().optional().describe(
    "For search: max snippets per thread. Default 2, max 5."
  ),
  seq: z.number().int().nullable().optional().describe(
    "For read (required): the seq of the hit to read around."
  ),
  limitBefore: z.number().int().positive().max(20).nullable().optional().describe(
    "For read: messages before the hit. Default 5, max 20."
  ),
  limitAfter: z.number().int().positive().max(20).nullable().optional().describe(
    "For read: messages after the hit. Default 5, max 20."
  ),
  includeTools: z.boolean().nullable().optional().describe(
    "For read: include safe tool result summaries. Raw tool payloads are never returned. Defaults false."
  ),
  maxCharsPerMessage: z.number().int().positive().max(4000).nullable().optional().describe(
    "For read: per-message text cap. Default 2000, max 4000."
  )
} satisfies z.ZodRawShape;

function validateCommonAction(
  data: { action: "search" | "read"; query?: string | null; threadId?: string | null; seq?: number | null },
  ctx: z.RefinementCtx,
  opts: { allowSearchThreadId: boolean }
): void {
  if (data.action === "search") {
    if (typeof data.query !== "string" || data.query.trim().length < 2) {
      ctx.addIssue({ code: "custom", path: ["query"], message: "query must be at least 2 characters for action 'search'" });
    }
    if (!opts.allowSearchThreadId && typeof data.threadId === "string" && data.threadId.trim() !== "") {
      ctx.addIssue({ code: "custom", path: ["threadId"], message: "threadId is not accepted for worker search" });
    }
    return;
  }
  if (typeof data.threadId !== "string" || data.threadId.trim() === "") {
    ctx.addIssue({ code: "custom", path: ["threadId"], message: "threadId is required for action 'read'" });
  }
  if (typeof data.seq !== "number") {
    ctx.addIssue({ code: "custom", path: ["seq"], message: "seq is required for action 'read'" });
  }
}

export const managerChatHistoryParams = z.object({
  ...COMMON_FIELDS,
  projectId: z.string().nullable().optional().describe(
    "For search: exact project id to search. Omit it to search every project's task records and the conversations outside any project. Do not pass a project name, slug, or path."
  ),
  // Overrides the shared description: the manager's own conversation is
  // what this search exists to reach, so it is never excluded.
  includeOwnThread: z.boolean().nullable().optional().describe(
    "For search: no-op for you; your own manager conversation is always searchable and no flag excludes it. "
    + "The flag only gates a worker's own thread."
  ),
  workerId: z.string().nullable().optional().describe(
    "For search: optional exact worker id filter. Must belong to the searched project. "
    + "Omit or pass an empty string unless you intentionally want to narrow to one worker. Never invent an id."
  ),
  threadId: z.string().nullable().optional().describe(
    "For read (required): the thread id of a chat_history search hit. "
    + "For search (optional): exact agent thread id filter, such as thr_... . Omit or pass an empty string unless you have a real thread id. Never invent an id."
  )
}).strict().superRefine((data, ctx) => validateCommonAction(data, ctx, { allowSearchThreadId: true }));

export const workerChatHistoryParams = z.object({
  ...COMMON_FIELDS,
  threadId: z.string().nullable().optional().describe(
    "For read (required): the thread id of a chat_history search hit. Not accepted for search."
  )
}).strict().superRefine((data, ctx) => validateCommonAction(data, ctx, { allowSearchThreadId: false }));
