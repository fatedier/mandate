import { z } from "zod";
import type { ToolDefinition } from "../tool-registry.js";
import type { ManagerThreadService } from "../manager-threads.js";
import { params } from "./thread-tools-schema.js";

export const NAME_THREAD_TOOL = "name_thread";

/** The manager names the thread it is talking in, and renames it when the
 *  user moves it on to another task. A name the user set stays; a duty
 *  thread's title stays too. Forgetting is safe: an unnamed thread shows the
 *  first line the user wrote. */
export function buildNameThreadTool(threads: ManagerThreadService): ToolDefinition<z.infer<typeof params>, string> {
  return {
    name: NAME_THREAD_TOOL,
    description:
      "Name this conversation thread in 2-6 words: in your first reply of a new thread, " +
      "and again when the user moves it on to a different task. A name the user set is kept.",
    parameters: params,
    handler: async (input, ctx) => {
      const result = threads.nameByAgent(ctx.threadId, input.title);
      if ("error" in result) throw new Error(result.error);
      switch (result.kind) {
        case "named": return `Named this thread "${result.title}".`;
        case "renamed": return `Renamed this thread "${result.title}" (was "${result.previous}").`;
        case "same": return `This thread is already named "${result.title}".`;
        case "user": return `The user named this thread "${result.title}"; it stays.`;
        case "duty": return "This is a duty thread; its title stays as set.";
      }
    }
  };
}
