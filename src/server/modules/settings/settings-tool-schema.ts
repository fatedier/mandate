import { z } from "zod";
import { SECRET_NAME_ERROR, isSecretName } from "../../../shared/secrets.js";

export const SETTINGS_TOOL = "settings";

export const SETTINGS_ACTIONS = [
  "get",
  "update",
  "create_provider",
  "update_provider",
  "delete_provider",
  "list_models",
  "probe_models",
  "check_provider",
  "set_pinned_models",
  "quotas",
  "create_mcp",
  "update_mcp",
  "delete_mcp",
  "check_mcp"
] as const;

export const SETTINGS_SECTIONS = [
  "all",
  "server",
  "models",
  "agent",
  "memory",
  "voice",
  "webSearch",
  "notifications",
  "retention",
  "schedules",
  "skills",
  "pinnedModels",
  "mcp"
] as const;

export type SettingsToolAction = (typeof SETTINGS_ACTIONS)[number];
export type SettingsToolSection = (typeof SETTINGS_SECTIONS)[number];

const secretRefSchema = z.object({
  path: z.string().trim().min(1)
    .describe("Dotted secret path in `patch` (e.g. `voice.apiKey`, `webSearch.kinds.tavily.apiKey`)."),
  secretName: z.string().trim().min(1)
    .describe("Saved secret name from `secrets`.")
}).strict();

// Use looseObject (never z.record) so generated JSON Schema stays free of
// `propertyNames`, which some model providers reject or warn on.
const patchObjectSchema = z.looseObject({});
const providerObjectSchema = z.looseObject({});
const mcpObjectSchema = z.looseObject({});

export const settingsToolParams = z.object({
  action: z.enum(SETTINGS_ACTIONS),
  section: z.enum(SETTINGS_SECTIONS).nullable().optional()
    .describe("For `get`: section to return (default `all`)."),
  patch: patchObjectSchema.nullable().optional()
    .describe("For `update`: partial settings patch (no plaintext secrets; use `secretRefs`)."),
  secretRefs: z.array(secretRefSchema).nullable().optional()
    .describe("For `update`: server-side secret injections into `patch`."),
  providerId: z.string().trim().nullable().optional()
    .describe("Provider ID (`prv_…`) or unique display name."),
  provider: providerObjectSchema.nullable().optional()
    .describe("For `create_provider`/`update_provider`/`probe_models`: provider fields (`apiKeySecret`/`proxySecret` for credentials)."),
  mcpId: z.string().trim().nullable().optional()
    .describe("MCP server ID (`mcp_…`) or unique name."),
  mcp: mcpObjectSchema.nullable().optional()
    .describe("For `create_mcp`/`update_mcp`: MCP server fields (`transport`: `http` or `stdio`; use `{{secret:name}}` for sensitive headers/env/OAuth `clientSecret`, or omit so the user configures secrets/OAuth in Settings UI)."),
  refresh: z.boolean().nullable().optional()
    .describe("For `list_models`/`quotas`: bypass cache."),
  pinned: z.array(z.string().trim().min(1)).nullable().optional()
    .describe("For `set_pinned_models`: full ordered `providerId/modelId` list."),
  modelRef: z.string().trim().nullable().optional()
    .describe("For `set_pinned_models`: single `providerId/modelId` ref with `pin`."),
  pin: z.boolean().nullable().optional()
    .describe("For `set_pinned_models`: true pins `modelRef`, false unpins."),
  confirmedByUser: z.boolean().nullable().optional()
    .describe("Set true only after explicit user confirmation for high-risk changes.")
}).strict().superRefine((input, ctx) => {
  if (input.secretRefs) {
    for (let i = 0; i < input.secretRefs.length; i++) {
      const ref = input.secretRefs[i]!;
      if (!isSecretName(ref.secretName)) {
        ctx.addIssue({ code: "custom", path: ["secretRefs", i, "secretName"], message: SECRET_NAME_ERROR });
      }
    }
  }
  switch (input.action) {
    case "update": {
      const hasPatch = input.patch != null && Object.keys(input.patch).length > 0;
      const hasRefs = Boolean(input.secretRefs && input.secretRefs.length > 0);
      if (!hasPatch && !hasRefs) {
        ctx.addIssue({ code: "custom", path: ["patch"], message: "`update` needs a non-empty `patch` or `secretRefs`." });
      }
      break;
    }
    case "create_provider":
    case "probe_models": {
      if (!input.provider) {
        ctx.addIssue({ code: "custom", path: ["provider"], message: `\`${input.action}\` requires \`provider\`.` });
      }
      break;
    }
    case "update_provider": {
      if (!input.providerId) {
        ctx.addIssue({ code: "custom", path: ["providerId"], message: "`update_provider` requires `providerId`." });
      }
      if (!input.provider) {
        ctx.addIssue({ code: "custom", path: ["provider"], message: "`update_provider` requires `provider`." });
      }
      break;
    }
    case "delete_provider":
    case "list_models":
    case "check_provider": {
      if (!input.providerId) {
        ctx.addIssue({ code: "custom", path: ["providerId"], message: `\`${input.action}\` requires \`providerId\`.` });
      }
      break;
    }
    case "create_mcp": {
      if (!input.mcp) {
        ctx.addIssue({ code: "custom", path: ["mcp"], message: "`create_mcp` requires `mcp`." });
      }
      break;
    }
    case "update_mcp": {
      if (!input.mcpId) {
        ctx.addIssue({ code: "custom", path: ["mcpId"], message: "`update_mcp` requires `mcpId`." });
      }
      if (!input.mcp) {
        ctx.addIssue({ code: "custom", path: ["mcp"], message: "`update_mcp` requires `mcp`." });
      }
      break;
    }
    case "delete_mcp":
    case "check_mcp": {
      if (!input.mcpId) {
        ctx.addIssue({ code: "custom", path: ["mcpId"], message: `\`${input.action}\` requires \`mcpId\`.` });
      }
      break;
    }
    case "set_pinned_models": {
      const hasList = input.pinned != null;
      const hasSingle = Boolean(input.modelRef) && typeof input.pin === "boolean";
      if (!hasList && !hasSingle) {
        ctx.addIssue({
          code: "custom",
          path: ["pinned"],
          message: "`set_pinned_models` requires either `pinned` (full list) or both `modelRef` and `pin`."
        });
      }
      if (hasList && (input.modelRef != null || input.pin != null)) {
        ctx.addIssue({
          code: "custom",
          path: ["pinned"],
          message: "Pass either `pinned` or `modelRef` + `pin`, not both."
        });
      }
      break;
    }
    default:
      break;
  }
});

export type SettingsToolInput = z.infer<typeof settingsToolParams>;
