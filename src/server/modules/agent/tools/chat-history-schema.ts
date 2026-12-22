import { z } from "zod";

export const timeRangeParams = z.object({
  preset: z.enum(["last7d", "last30d", "last90d", "projectLifetime", "all"]).nullable().optional().describe("Default `last90d`; use `all`/`projectLifetime` if `since` >90d ago."),
  since: z.string().nullable().optional().describe("ISO lower bound."),
  until: z.string().nullable().optional().describe("ISO upper bound.")
}).nullable().optional();

const COMMON_FIELDS = {
  action: z.enum(["search", "read"]),
  query: z.string().nullable().optional().describe("Search: query (>=2 chars)."),
  timeRange: timeRangeParams.describe("Search: time window."),
  includeArchived: z.boolean().nullable().optional().describe("Search: include archived threads/worker chats (default false; task records always include archived workers)."),
  includeOwnThread: z.boolean().nullable().optional().describe("Search: include own thread (default false)."),
  limit: z.number().int().positive().max(10).nullable().optional().describe("Search: max threads (default 5, max 10)."),
  snippetsPerThread: z.number().int().positive().max(5).nullable().optional().describe("Search: max snippets/thread (default 2, max 5)."),
  seq: z.number().int().nullable().optional().describe("Read (required): hit seq."),
  limitBefore: z.number().int().positive().max(20).nullable().optional().describe("Read: msgs before (default 5, max 20)."),
  limitAfter: z.number().int().positive().max(20).nullable().optional().describe("Read: msgs after (default 5, max 20)."),
  includeTools: z.boolean().nullable().optional().describe("Read: include tool summaries (default false)."),
  maxCharsPerMessage: z.number().int().positive().max(4000).nullable().optional().describe("Read: char cap/msg (default 2000, max 4000).")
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
  projectId: z.string().nullable().optional().describe("Search: exact project id (not name/path); omit for all task records + non-project chats."),
  // Overrides the shared description: the manager's own conversation is
  // what this search exists to reach, so it is never excluded.
  includeOwnThread: z.boolean().nullable().optional().describe("No-op (own thread always searched)."),
  workerId: z.string().nullable().optional().describe("Search: exact worker id in project."),
  threadId: z.string().nullable().optional().describe("Read (required) or search (exact `thr_…` id).")
}).strict().superRefine((data, ctx) => validateCommonAction(data, ctx, { allowSearchThreadId: true }));

export const workerChatHistoryParams = z.object({
  ...COMMON_FIELDS,
  threadId: z.string().nullable().optional().describe("Read (required): hit thread id (invalid on search).")
}).strict().superRefine((data, ctx) => validateCommonAction(data, ctx, { allowSearchThreadId: false }));
