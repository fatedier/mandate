import { z } from "zod";
import { MCP_SCOPES, MCP_TRANSPORTS } from "../../../shared/mcp.js";

const kvPatchEntrySchema = z.object({
  key: z.string(),
  value: z.string().optional(),
  keepExisting: z.boolean().optional()
});

const kvInputSchema = z.union([
  z.record(z.string(), z.string()),
  z.array(kvPatchEntrySchema)
]);

const authSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({ type: z.literal("headers") }),
  z.object({
    type: z.literal("oauth"),
    oauthClientId: z.string().optional(),
    clientSecret: z.string().optional(),
    keepExistingClientSecret: z.boolean().optional(),
    scopes: z.array(z.string()).optional(),
    callbackPort: z.number().finite().int().optional()
  })
]);

const sharedFields = {
  enabled: z.boolean().optional(),
  description: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: kvInputSchema.optional(),
  url: z.string().optional(),
  headers: kvInputSchema.optional(),
  proxy: z.string().optional(),
  auth: authSchema.optional(),
  scopes: z.array(z.enum(MCP_SCOPES)).optional(),
  disabledTools: z.array(z.string()).optional(),
  timeoutMs: z.number().finite().int().optional()
};

export const createMcpSchema = z.object({
  name: z.string(),
  transport: z.enum(MCP_TRANSPORTS),
  ...sharedFields
});

export const patchMcpSchema = z.object({
  name: z.string().optional(),
  transport: z.enum(MCP_TRANSPORTS).optional(),
  ...sharedFields
});

export function formatMcpValidationError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return "Invalid MCP server payload.";
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return `${path}${first.message}`;
}
