import { z } from "zod";

/** Input schema for `describe_tools`: batch-loads full descriptions and JSON
 *  Schemas for one or more deferred tools on demand. */
export const describeToolsParams = z.object({
  tools: z.array(z.string().trim().min(1)).min(1)
    .describe("One or more deferred tool names to load full descriptions and input schemas for.")
});

/** Input schema for `call_tool`: invokes a deferred tool by name with its
 *  arguments object. Uses `z.looseObject({})` (free of `propertyNames`) so all
 *  native providers and ACP CLIs accept it without schema warnings. */
export const callToolParams = z.object({
  tool: z.string().trim().min(1)
    .describe("Deferred tool name to execute."),
  args: z.looseObject({})
    .describe("Arguments object matching the target tool's schema.")
});
