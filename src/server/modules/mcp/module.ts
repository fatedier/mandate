import type { MandateModule } from "../module.js";
import { toolPack } from "../../runtime/tool-packs.js";
import { initializeMcpSchema } from "./schema.js";
import { mountMcpRoutes } from "./mcp-routes.js";
import { buildMcpTool, DEFAULT_MCP_FOREGROUND_MS } from "./mcp-tool.js";

/** User-configured custom MCP servers (`stdio` and Streamable HTTP).
 *  Mounted under Settings › MCP and exposed to agents via a single `mcp` tool
 *  only when at least one server is enabled for that scope. */
export const mcpModule: MandateModule = {
  id: "mcp",
  schema: [initializeMcpSchema],
  mountRoutes: (app, { deps }) => {
    if (deps.mcp) mountMcpRoutes(app, deps.mcp);
  },
  commonToolPacks: (ctx) => {
    if (!ctx.mcp) return [];
    if (ctx.scope !== "worker" && ctx.scope !== "manager") return [];
    return [
      toolPack("mcp.core", [ctx.scope], [
        buildMcpTool({
          service: ctx.mcp,
          scope: ctx.scope,
          supportsToolResultImagesForThread: ctx.supportsToolResultImagesForThread,
          commands: ctx.commands ?? null,
          foregroundMs: DEFAULT_MCP_FOREGROUND_MS
        })
      ])
    ];
  }
};
