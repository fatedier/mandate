import { z } from "zod";
import type { ToolDefinition } from "../tool-registry.js";
import { endSweepParams } from "./sweep-tools-schema.js";

/** What the sweep timer needs to expose. Kept to two methods so the tool can be
 *  tested without a sweep timer, and so the timer's other state stays private. */
export interface SweepController {
  /** Per thread: each manager thread sweeps only its own workers. */
  endSweep(threadId: string): void;
  isEnded(threadId: string): boolean;
}

interface EndSweepResult {
  ended: true;
  reason: string;
}

/**
 * A manager's way of saying it looked and found nothing.
 *
 * This has to be an explicit call. "Did nothing this turn" and "checked and
 * confirmed nothing needs doing" are the same thing from the runtime's side;
 * the call is what separates a conclusion from an omission.
 *
 * There is no matching `start_sweep`. The sweep resumes on the next work-item
 * change, so nothing has to remember to turn it back on.
 */
export function buildEndSweepTool(controller: SweepController): ToolDefinition<
  z.infer<typeof endSweepParams>,
  EndSweepResult
> {
  return {
    name: "end_sweep",
    description:
      "Stop this thread's periodic stall sweep. Call this only when every one of this thread's " +
      "workers is either finished, moving, or waiting on the user. You will not be woken by the sweep " +
      "again until new work arrives. If anything is still stalled and unchanged, do NOT call " +
      "this — act on it now or schedule an alarm (`alarms` `schedule`), because unchanged stalled items will not trigger another sweep wake.",
    parameters: endSweepParams,
    handler: async (input, ctx) => {
      controller.endSweep(ctx.threadId);
      return { ended: true, reason: input.reason };
    }
  };
}

export function buildSweepTools(controller: SweepController): ToolDefinition[] {
  return [buildEndSweepTool(controller)];
}
