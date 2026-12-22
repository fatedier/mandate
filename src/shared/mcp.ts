import { isSecretName } from "./secrets.js";

export const MCP_TRANSPORTS = ["stdio", "http"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export const MCP_SCOPES = ["personal", "manager", "worker"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export const DEFAULT_MCP_SCOPES: readonly McpScope[] = ["personal", "manager", "worker"];
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;
export const MIN_MCP_TIMEOUT_MS = 1_000;
export const MAX_MCP_TIMEOUT_MS = 600_000;

export const MCP_NAME_MAX_CHARS = 60;
export const MCP_DESCRIPTION_MAX_CHARS = 300;
export const MCP_SECRET_REF_RE = /\{\{secret:([A-Za-z0-9._-]+)\}\}/g;

export const MIN_MCP_CALLBACK_PORT = 1024;
export const MAX_MCP_CALLBACK_PORT = 65535;

export interface McpOAuthAuthConfig {
  type: "oauth";
  /** Optional pre-registered OAuth client ID. Omit to use Dynamic Client Registration (RFC 7591). */
  oauthClientId?: string;
  /** Optional pre-registered OAuth client secret (supports `{{secret:name}}`; never returned raw in DTOs). */
  clientSecret?: string;
  /** Optional requested OAuth scopes. */
  scopes?: string[];
  /** Optional fixed loopback callback port (1024-65535) for pre-registered OAuth apps. */
  callbackPort?: number;
}

export interface McpOAuthAuthPatchConfig extends McpOAuthAuthConfig {
  /** Preserve an already-stored raw clientSecret on update without resending it. */
  keepExistingClientSecret?: boolean;
}

export type McpAuthConfig =
  | { type: "none" }
  | { type: "headers" }
  | McpOAuthAuthConfig;

export type McpAuthPatchConfig =
  | { type: "none" }
  | { type: "headers" }
  | McpOAuthAuthPatchConfig;

/** Sanitized auth config returned in API DTOs (raw OAuth client secrets are omitted). */
export type McpAuthConfigDto =
  | { type: "none" }
  | { type: "headers" }
  | Omit<McpOAuthAuthConfig, "clientSecret">;

export type McpOAuthStatus = "unauthenticated" | "authenticated" | "expired" | "reauth_required";

export interface McpOAuthStatusDto {
  status: McpOAuthStatus;
  hasRefreshToken: boolean;
  expiresAt: string | null;
  scopes: string[];
  issuer: string | null;
  clientSecretConfigured: boolean;
  /** Non-empty only when clientSecret is a pure `{{secret:name}}` reference. */
  clientSecretRef: string;
  lastError: string | null;
}

export interface McpCachedToolDto {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

/** Stored server configuration (persisted in SQLite `mcp_servers.config_json`). */
export interface McpServerConfig {
  description?: string;
  /** stdio transport */
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** http (Streamable HTTP) transport */
  url?: string;
  headers?: Record<string, string>;
  proxy?: string;
  /** Phase 2 extensible auth metadata (defaults to headers/none in v1). */
  auth?: McpAuthConfig;
  /** Allowed agent scopes. */
  scopes: McpScope[];
  /** Per-server disabled tool names (blacklist). */
  disabledTools: string[];
  /** Per-call timeout in milliseconds. */
  timeoutMs: number;
}

/** Sanitized key-value entry returned to the client UI (sensitive raw values are never sent back). */
export interface McpKeyValueEntryDto {
  key: string;
  /** Empty string when `sensitive && configured && !secretRef` so raw secrets never leave the server. */
  value: string;
  sensitive: boolean;
  configured: boolean;
  /** Set when the stored value contains `{{secret:name}}` reference(s) rather than a raw inline secret. */
  hasSecretRef: boolean;
}

export type McpConnectionStatus = "idle" | "connected" | "error";

export interface McpServerDto {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  description: string;
  /** stdio fields */
  command?: string;
  args?: string[];
  cwd?: string;
  env: McpKeyValueEntryDto[];
  /** http fields */
  url?: string;
  headers: McpKeyValueEntryDto[];
  proxy: string;
  auth: McpAuthConfigDto;
  /** Present when `transport === "http"` and `auth.type === "oauth"`. */
  oauth?: McpOAuthStatusDto;
  scopes: McpScope[];
  disabledTools: string[];
  timeoutMs: number;
  status: McpConnectionStatus;
  cachedTools: McpCachedToolDto[];
  lastCheckedAt: string | null;
  lastError: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface McpKeyValuePatchEntry {
  key: string;
  /** Provide a new value, or omit / pass `keepExisting: true` to preserve an existing sensitive value on update. */
  value?: string;
  keepExisting?: boolean;
}

export interface McpServerWriteInput {
  name: string;
  enabled?: boolean;
  transport: McpTransport;
  description?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: McpKeyValuePatchEntry[] | Record<string, string>;
  url?: string;
  headers?: McpKeyValuePatchEntry[] | Record<string, string>;
  proxy?: string;
  auth?: McpAuthPatchConfig;
  scopes?: McpScope[];
  disabledTools?: string[];
  timeoutMs?: number;
}

export interface McpServerPatchInput {
  name?: string;
  enabled?: boolean;
  transport?: McpTransport;
  description?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: McpKeyValuePatchEntry[] | Record<string, string>;
  url?: string;
  headers?: McpKeyValuePatchEntry[] | Record<string, string>;
  proxy?: string;
  auth?: McpAuthPatchConfig;
  scopes?: McpScope[];
  disabledTools?: string[];
  timeoutMs?: number;
}

export interface McpServersResponseDto {
  servers: McpServerDto[];
}

export interface McpServerTestResponseDto {
  ok: boolean;
  server: McpServerDto;
  toolCount: number;
  latencyMs: number;
  error?: string;
}

export interface McpImportResponseDto {
  imported: McpServerDto[];
  servers: McpServerDto[];
}

export interface McpOAuthStartResponseDto {
  status: "pending";
  requestId: string;
  serverId: string;
  url: string;
  redirectUri: string;
  opened: boolean;
}

export type McpOAuthSessionStatusDto =
  | { status: "pending"; serverId: string; startedAt: string }
  | { status: "authenticated"; serverId: string; server: McpServerDto }
  | { status: "failed"; serverId: string; error: string; cancelled?: boolean };

export interface McpOAuthCancelResponseDto {
  cancelled: boolean;
  notFound?: boolean;
  status?: McpOAuthSessionStatusDto;
}

const SENSITIVE_KEY_RE = /(?:auth|token|key|secret|password|passwd|cookie|credential|bearer|private)/i;

export function isSensitiveMcpKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

export function extractSecretRefs(value: string): string[] {
  const out: string[] = [];
  for (const match of value.matchAll(MCP_SECRET_REF_RE)) {
    const name = match[1];
    if (name && isSecretName(name)) out.push(name);
  }
  return out;
}

export function normalizeMcpNameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

export function isValidMcpName(name: string): boolean {
  const trimmed = name.normalize("NFC").trim();
  return trimmed.length >= 1 && trimmed.length <= MCP_NAME_MAX_CHARS && !/[\r\n]/.test(trimmed);
}

export function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const PURE_SECRET_REF_VALUE_RE = /^(?:(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+)?\{\{secret:[A-Za-z0-9._-]+\}\}$/i;

/** True only when the entire value is a secret reference (optionally preceded
 *  by a standard auth scheme prefix like `Bearer `), with no inline literal secret. */
export function isPureSecretRefValue(value: string): boolean {
  const trimmed = value.trim();
  if (!PURE_SECRET_REF_VALUE_RE.test(trimmed)) return false;
  const refs = extractSecretRefs(trimmed);
  return refs.length === 1;
}

export function sanitizeMcpKeyValueMap(map: Record<string, string> | undefined): McpKeyValueEntryDto[] {
  if (!map) return [];
  return Object.entries(map).map(([key, value]) => {
    const hasSecretRef = extractSecretRefs(value).length > 0;
    const pureSecretRef = isPureSecretRefValue(value);
    const sensitive = isSensitiveMcpKey(key) && !pureSecretRef;
    return {
      key,
      value: sensitive ? "" : value,
      sensitive,
      configured: value.length > 0,
      hasSecretRef
    };
  });
}

export interface ParsedMcpImportResult {
  entries: McpServerWriteInput[];
}

/**
 * Parses standard MCP client JSON (`{ "mcpServers": { "<name>": { ... } } }` or
 * bare `{ "<name>": { ... } }`) into v1 `stdio` / `http` (Streamable HTTP) write inputs.
 * Rejects deprecated legacy `sse` entries with an actionable message.
 */
export function parseMcpServersImportJson(rawJson: string): ParsedMcpImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Invalid JSON. Paste a valid mcpServers object.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON must be an object containing `mcpServers` or server entries.");
  }
  const root = parsed as Record<string, unknown>;
  const container = root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
    ? (root.mcpServers as Record<string, unknown>)
    : root;

  const entries: McpServerWriteInput[] = [];
  for (const [rawName, rawSpec] of Object.entries(container)) {
    const name = rawName.normalize("NFC").trim();
    if (!isValidMcpName(name)) {
      throw new Error(`Invalid MCP server name "${rawName}".`);
    }
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(`Server "${name}" must be a JSON object.`);
    }
    const spec = rawSpec as Record<string, unknown>;
    const rawType = typeof spec.type === "string" ? spec.type.trim().toLowerCase() : "";
    if (rawType === "sse") {
      throw new Error(
        `Server "${name}" uses deprecated legacy SSE transport, which is not supported. Use Streamable HTTP ("url") or bridge via stdio ("npx -y mcp-remote <url>").`
      );
    }
    const command = typeof spec.command === "string" ? spec.command.trim() : "";
    const url = typeof spec.url === "string" ? spec.url.trim() : (typeof spec.serverUrl === "string" ? spec.serverUrl.trim() : "");
    const isHttp = rawType === "http" || rawType === "streamable-http" || rawType === "streamable_http" || (!command && Boolean(url));
    const isStdio = rawType === "stdio" || (!isHttp && Boolean(command));

    if (!isHttp && !isStdio) {
      throw new Error(`Server "${name}" must specify either "command" (stdio) or "url" (Streamable HTTP).`);
    }
    if (isHttp && !isValidHttpUrl(url)) {
      throw new Error(`Server "${name}" has an invalid HTTP(S) url.`);
    }

    const args = Array.isArray(spec.args)
      ? spec.args.map((item) => {
          if (typeof item !== "string") throw new Error(`Server "${name}" args must be strings.`);
          return item;
        })
      : [];

    const toStringMap = (value: unknown, field: string): Record<string, string> | undefined => {
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`Server "${name}" ${field} must be an object of string key/values.`);
      }
      const map: Record<string, string> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const key = k.trim();
        if (!key) continue;
        if (typeof v !== "string") throw new Error(`Server "${name}" ${field}.${key} must be a string.`);
        map[key] = v;
      }
      return map;
    };

    const env = toStringMap(spec.env, "env");
    const headers = toStringMap(spec.headers, "headers");
    const cwd = typeof spec.cwd === "string" && spec.cwd.trim() ? spec.cwd.trim() : undefined;
    const description = typeof spec.description === "string" ? spec.description.trim().slice(0, MCP_DESCRIPTION_MAX_CHARS) : undefined;
    const enabled = typeof spec.disabled === "boolean" ? !spec.disabled : (typeof spec.enabled === "boolean" ? spec.enabled : true);
    const timeoutMs = typeof spec.timeoutMs === "number" && Number.isFinite(spec.timeoutMs)
      ? Math.min(MAX_MCP_TIMEOUT_MS, Math.max(MIN_MCP_TIMEOUT_MS, Math.round(spec.timeoutMs)))
      : DEFAULT_MCP_TIMEOUT_MS;

    entries.push({
      name,
      enabled,
      transport: isHttp ? "http" : "stdio",
      ...(description ? { description } : {}),
      ...(isStdio ? { command, args, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) } : {}),
      ...(isHttp ? { url, ...(headers ? { headers } : {}) } : {}),
      scopes: [...DEFAULT_MCP_SCOPES],
      disabledTools: [],
      timeoutMs
    });
  }

  if (entries.length === 0) {
    throw new Error("No MCP servers found in the pasted JSON.");
  }
  return { entries };
}
