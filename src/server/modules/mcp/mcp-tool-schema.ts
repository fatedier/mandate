import { z } from "zod";

/** Unified `mcp` gateway tool parameters. Every field besides `action` is
 *  optional/nullable because models often fill unused keys. */
export const mcpToolParams = z.object({
  action: z.enum(["list_servers", "list_tools", "call"]).describe(
    "`list_servers`: see available MCP servers; `list_tools`: inspect a server's tools & input schemas; `call`: invoke one MCP tool."
  ),
  server: z.string().nullable().optional().describe("MCP server name (required for `list_tools` and `call`; from `list_servers`)."),
  query: z.string().nullable().optional().describe("For `list_tools`: optional case-insensitive keyword filter on tool name/description."),
  refresh: z.boolean().nullable().optional().describe("For `list_tools`: set true to re-fetch live tools instead of reading cached tools."),
  tool: z.string().nullable().optional().describe("For `call` (required): exact tool name from `list_tools`."),
  // Use `z.looseObject({})` (free of `propertyNames`) so all model providers accept the schema.
  arguments: z.looseObject({}).nullable().optional().describe("For `call`: JSON arguments object matching the tool's inputSchema.")
});
