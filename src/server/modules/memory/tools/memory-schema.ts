import { z } from "zod";

const READ_FIELDS = {
  query: z.string().nullable().optional().describe("Search query."),
  target: z.enum(["memory", "project", "user", ""]).nullable().optional().describe("Read target: memory/task record, project brief, or user brief."),
  id: z.string().nullable().optional().describe("Memory or task record id (read/update/forget)."),
  project: z.string().nullable().optional().describe("Project name or id (search filter, read target=project, or remember scope=project — required for non-workers; ignored on update)."),
  type: z.enum(["preference", "knowledge", ""]).nullable().optional().describe("Search filter or remember (required): preference (user rule) or knowledge (non-repo fact); ignored on update."),
  includeArchived: z.boolean().nullable().optional().describe("Search: include archived."),
  maxResults: z.number().int().min(1).max(20).nullable().optional().describe("Search: max results (default 8, 1-20).")
};

/** One tool with an action. Only the chosen action's fields are read, so
 *  other fields accept null or blank as a model fills them. */
export const memoryParams = z.object({
  action: z.enum(["search", "read", "remember", "update", "forget"]),
  ...READ_FIELDS,
  scope: z.enum(["user", "project", ""]).nullable().optional().describe("Remember (required): user (everywhere) or project; ignored on update."),
  content: z.string().nullable().optional().describe("Remember/update: full concise text in original language."),
  userQuote: z.string().nullable().optional().describe("Remember/update: >=4 exact verbatim chars from a direct user/voice message in this thread (verified; never relayed agent text). Omitting on update clears user attribution."),
  reason: z.string().nullable().optional().describe("Forget: one-sentence reason.")
}).strict();

/** Read-only subset (`search` and `read`) for subagents and other read-only scopes. */
export const readOnlyMemoryParams = z.object({
  action: z.enum(["search", "read"]),
  query: READ_FIELDS.query,
  target: READ_FIELDS.target,
  id: z.string().nullable().optional().describe("Read (target=memory): memory or task record id."),
  project: z.string().nullable().optional().describe("Project name or id (search filter or read target=project)."),
  type: READ_FIELDS.type,
  includeArchived: READ_FIELDS.includeArchived,
  maxResults: READ_FIELDS.maxResults
}).strict();

/** Skill-review lookup subset (`search` across all projects, plus `read`). */
export const reviewMemoryParams = z.object({
  action: z.enum(["search", "read"]),
  query: READ_FIELDS.query,
  target: READ_FIELDS.target,
  id: z.string().nullable().optional().describe("Read (target=memory): memory or task record id."),
  project: z.string().nullable().optional().describe("Read (target=project): project name or id (ignored for search)."),
  type: READ_FIELDS.type,
  includeArchived: READ_FIELDS.includeArchived,
  maxResults: READ_FIELDS.maxResults
}).strict();
