import { z } from "zod";
import { BOOKMARK_KINDS } from "../../../shared/api/bookmarks.js";
import {
  HANDOFF_CONTEXT_PARAM_DESCRIPTION,
  HANDOFF_REQUEST_PARAM_DESCRIPTION
} from "./voice-texts.js";

/** Parameters for `handoff_to_personal` in Layer 2 VoiceAssistantRunner. */
export const voiceHandoffParams = z.object({
  request: z.string().min(1).describe(HANDOFF_REQUEST_PARAM_DESCRIPTION),
  context: z.string().optional().describe(HANDOFF_CONTEXT_PARAM_DESCRIPTION)
});

/** Read-only narrowed schemas for multi-action tools exposed in Layer 2. */
export const voiceReadonlyThreadsParams = z.object({
  action: z.enum(["list", "read"]).describe("list or read."),
  threadId: z.string().nullable().optional().describe("Thread id, required for read."),
  archived: z.boolean().nullable().optional().describe("List only: true to list archived threads."),
  limit: z.number().int().nullable().optional().describe("Read only: max messages to read.")
});

export const voiceReadonlyTaskBoardParams = z.object({
  action: z.enum(["list", "read"]).describe("list or read."),
  taskId: z.string().nullable().optional().describe("Task id, required for read."),
  includeClosed: z.boolean().nullable().optional().describe("List only: include closed tasks.")
});

export const voiceReadonlyCalendarParams = z.object({
  action: z.enum(["read"]).describe("read."),
  id: z.string().nullable().optional().describe("Optional single entry id."),
  from: z.string().nullable().optional().describe("Start date YYYY-MM-DD (defaults to today)."),
  to: z.string().nullable().optional().describe("End date YYYY-MM-DD (defaults to 7 days after from).")
});

export const voiceReadonlyBookmarksParams = z.object({
  action: z.enum(["list", "read"]).describe("list or read."),
  bookmarkId: z.string().nullable().optional().describe("Bookmark id (bmk_...), required for read."),
  kind: z.enum([...BOOKMARK_KINDS, ""]).nullable().optional().describe("List only: optional kind filter (reply, canvas, thread, task)."),
  query: z.string().nullable().optional().describe("List only: optional search substring."),
  limit: z.number().int().min(1).max(100).nullable().optional().describe("List only: max bookmarks to return.")
});

export const voiceReadonlyCanvasParams = z.object({
  action: z.enum(["read", "outline"]).describe("read or outline."),
  canvasId: z.string().describe("Canvas id.")
});

export const voiceReadonlyProjectsParams = z.object({
  action: z.enum(["list"]).describe("list.")
});

export const voiceReadonlyMemoryParams = z.object({
  action: z.enum(["search", "read"]).describe("search or read."),
  query: z.string().nullable().optional().describe("For search: natural language or keywords."),
  target: z.enum(["memory", "project", "user", ""]).nullable().optional().describe("For read: memory, project, or user."),
  id: z.string().nullable().optional().describe("For read (target \"memory\"): memory or task record id."),
  project: z.string().nullable().optional().describe("Optional project name or id (for search filter or read target \"project\")."),
  type: z.enum(["preference", "knowledge", ""]).nullable().optional().describe("For search: preference or knowledge."),
  includeArchived: z.boolean().nullable().optional().describe("For search: include archived memories."),
  maxResults: z.number().int().min(1).max(20).nullable().optional().describe("For search: max results (1-20).")
});

export const voiceReadonlyWorkersParams = z.object({
  action: z.enum(["list", "status", "read", "plan"]).describe("list, status, read, or plan."),
  projectId: z.string().nullable().optional().describe("For list: optional project id filter."),
  workerId: z.string().nullable().optional().describe("For status, read, or plan: worker id."),
  limit: z.number().int().positive().max(50).nullable().optional().describe("For read: max messages to read."),
  includeHistory: z.boolean().nullable().optional().describe("For plan: include older completed steps and earlier goals.")
});

export const voiceReadonlyAlarmsParams = z.object({
  action: z.enum(["list"]).describe("list."),
  includeFired: z.boolean().nullable().optional().describe("Include fired/canceled alarms in addition to pending ones (default false).")
});

export const voiceReadonlySchedulesParams = z.object({
  action: z.enum(["list"]).describe("list.")
});
