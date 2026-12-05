import { z } from "zod";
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

export const voiceReadonlyCanvasParams = z.object({
  action: z.enum(["read", "outline"]).describe("read or outline."),
  canvasId: z.string().describe("Canvas id.")
});
