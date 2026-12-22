import { z } from "zod";

export const CANVAS_ACTIONS = ["create", "publish", "read", "outline", "remove_section"] as const;

/** One tool for every canvas action. A field another action takes is optional
 *  here and checked by the handler: a model fills a field it has no value for
 *  with "", which is no value. */
export const managerCanvasParams = z.object({
  action: z.enum(CANVAS_ACTIONS),
  canvasId: z.string().nullable().optional().describe("Canvas id (every action except create)."),
  title: z.string().max(120).nullable().optional().describe("Create only: initial title (later read from <title> or canvas.json on publish)."),
  // "" or null is a model's filler for a field it has nothing for: no kind.
  kind: z.enum(["report", "design", ""]).nullable().optional().describe('Create only: "report" (default) or "design".'),
  projectId: z.string().nullable().optional().describe("Create only: project id (omit for a global canvas)."),
  index: z.number().int().nullable().optional().describe("remove_section only: 1-based block index from outline (shifts after removals)."),
  expectLabel: z.string().nullable().optional().describe("remove_section only: label from outline at index.")
}).strict();

/** A worker's canvases go under its own project: it names none. */
export const workerCanvasParams = managerCanvasParams.omit({ projectId: true }).strict();

export type CanvasParams = z.infer<typeof managerCanvasParams>;
