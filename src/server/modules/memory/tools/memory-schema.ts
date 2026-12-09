import { z } from "zod";

const READ_FIELDS = {
  query: z.string().nullable().optional().describe("For search: natural language or keywords."),
  target: z.enum(["memory", "project", "user"]).nullable().optional().describe("For read: what to read — one memory or task record by id, a project's brief, or the user brief."),
  id: z.string().nullable().optional().describe("For read (target \"memory\"), update, or forget: the memory's or task record's id."),
  project: z.string().nullable().optional().describe("A project's name or id: for search (optional filter), read (target \"project\"), or remember (scope \"project\")."),
  type: z.enum(["preference", "knowledge"]).nullable().optional().describe(
    "preference: how the user wants things done — a working rule. knowledge: a fact the project's files and their history do not show."
  ),
  includeArchived: z.boolean().nullable().optional().describe("For search: include archived memories."),
  maxResults: z.number().int().min(1).max(20).nullable().optional().describe("For search: maximum results to return (1-20).")
};

/** One tool with an action. Only the chosen action's fields are read, so
 *  other fields accept null or blank as a model fills them. */
export const memoryParams = z.object({
  action: z.enum(["search", "read", "remember", "update", "forget"]),
  ...READ_FIELDS,
  scope: z.enum(["user", "project"]).nullable().optional().describe("For remember: user (true everywhere) or project (true for one project)."),
  content: z.string().nullable().optional().describe("For remember (one durable thing, in a few sentences, in the language it was said in) or update (the corrected memory, whole)."),
  userQuote: z.string().nullable().optional().describe("For remember or update when recording what the user told you: their exact words from this conversation. Checked against the user's messages."),
  reason: z.string().nullable().optional().describe("For forget: why, in a sentence — what the user said, or what proved it wrong.")
}).strict();

/** Read-only subset (`search` and `read`) for subagents and other read-only scopes. */
export const readOnlyMemoryParams = z.object({
  action: z.enum(["search", "read"]),
  query: READ_FIELDS.query,
  target: READ_FIELDS.target,
  id: z.string().nullable().optional().describe("For read (target \"memory\"): the memory's or task record's id."),
  project: z.string().nullable().optional().describe("A project's name or id: for search (optional filter) or read (target \"project\")."),
  type: READ_FIELDS.type,
  includeArchived: READ_FIELDS.includeArchived,
  maxResults: READ_FIELDS.maxResults
}).strict();

/** Skill-review lookup subset (`search` across all projects, plus `read`). */
export const reviewMemoryParams = z.object({
  action: z.enum(["search", "read"]),
  query: READ_FIELDS.query,
  target: READ_FIELDS.target,
  id: z.string().nullable().optional().describe("For read (target \"memory\"): the memory's or task record's id."),
  project: z.string().nullable().optional().describe("For read (target \"project\"): the project's name or id. Ignored for search so preferences across every project are found."),
  type: READ_FIELDS.type,
  includeArchived: READ_FIELDS.includeArchived,
  maxResults: READ_FIELDS.maxResults
}).strict();
