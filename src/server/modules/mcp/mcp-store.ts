import type { Database } from "bun:sqlite";
import { newId } from "../../platform/ids.js";
import {
  DEFAULT_MCP_SCOPES,
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_CALLBACK_PORT,
  MAX_MCP_TIMEOUT_MS,
  MCP_DESCRIPTION_MAX_CHARS,
  MCP_SCOPES,
  MCP_TRANSPORTS,
  MIN_MCP_CALLBACK_PORT,
  MIN_MCP_TIMEOUT_MS,
  isValidHttpUrl,
  isValidMcpName,
  normalizeMcpNameKey,
  type McpAuthConfig,
  type McpAuthPatchConfig,
  type McpCachedToolDto,
  type McpKeyValuePatchEntry,
  type McpScope,
  type McpServerConfig,
  type McpServerPatchInput,
  type McpServerWriteInput,
  type McpTransport
} from "../../../shared/mcp.js";

/** Validation or conflict error whose message is safe to show the caller. */
export class McpRefusal extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = "McpRefusal";
  }
}

export interface StoredMcpServer {
  id: string;
  name: string;
  nameKey: string;
  enabled: boolean;
  transport: McpTransport;
  config: McpServerConfig;
  configRevision: number;
  cachedTools: McpCachedToolDto[];
  lastCheckedAt: string | null;
  lastError: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

interface RawMcpRow {
  id: string;
  name: string;
  name_key: string;
  enabled: number;
  transport: string;
  config_json: string;
  config_revision: number;
  cached_tools_json: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function normalizeScopes(raw: readonly string[] | undefined, fallback: readonly McpScope[]): McpScope[] {
  if (raw === undefined) return [...fallback];
  const allowed = new Set<string>(MCP_SCOPES);
  const out: McpScope[] = [];
  for (const item of raw) {
    if (allowed.has(item) && !out.includes(item as McpScope)) {
      out.push(item as McpScope);
    }
  }
  return out;
}

function normalizeDisabledTools(raw: readonly string[] | undefined, fallback: readonly string[]): string[] {
  if (raw === undefined) return [...fallback];
  const out: string[] = [];
  for (const item of raw) {
    const name = typeof item === "string" ? item.trim() : "";
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

function normalizeTimeoutMs(raw: number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw)) throw new McpRefusal("Timeout must be a finite number.", 400);
  return Math.min(MAX_MCP_TIMEOUT_MS, Math.max(MIN_MCP_TIMEOUT_MS, Math.round(raw)));
}

function normalizeArgs(raw: readonly string[] | undefined, fallback: readonly string[]): string[] {
  if (raw === undefined) return [...fallback];
  return raw.map((item) => {
    if (typeof item !== "string") throw new McpRefusal("Command arguments must be strings.", 400);
    return item;
  });
}

function normalizeOAuthScopes(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    for (const part of item.split(/[\s,]+/)) {
      const trimmed = part.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeCallbackPort(raw: number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || raw < MIN_MCP_CALLBACK_PORT || raw > MAX_MCP_CALLBACK_PORT) {
    throw new McpRefusal(
      `OAuth callback port must be an integer between ${MIN_MCP_CALLBACK_PORT} and ${MAX_MCP_CALLBACK_PORT}.`,
      400
    );
  }
  return raw;
}

function normalizeAuth(
  raw: McpAuthPatchConfig | undefined,
  transport: McpTransport,
  headers: Record<string, string> | undefined,
  existing?: McpAuthConfig
): McpAuthConfig {
  if (transport !== "http") {
    return { type: "none" };
  }
  const source = raw ?? existing;
  if (source?.type === "oauth") {
    const existingOAuth = existing?.type === "oauth" ? existing : undefined;
    const rawPatch = raw?.type === "oauth" ? raw : undefined;
    const oauthClientId = (rawPatch?.oauthClientId !== undefined ? rawPatch.oauthClientId : (existingOAuth?.oauthClientId ?? "")).trim();
    let clientSecret = existingOAuth?.clientSecret ?? "";
    if (rawPatch) {
      if (rawPatch.keepExistingClientSecret) {
        clientSecret = existingOAuth?.clientSecret ?? "";
      } else if (rawPatch.clientSecret !== undefined) {
        clientSecret = rawPatch.clientSecret;
      } else {
        clientSecret = "";
      }
    }
    const scopes = rawPatch !== undefined
      ? normalizeOAuthScopes(rawPatch.scopes)
      : normalizeOAuthScopes(existingOAuth?.scopes);
    const callbackPort = rawPatch !== undefined
      ? normalizeCallbackPort(rawPatch.callbackPort)
      : normalizeCallbackPort(existingOAuth?.callbackPort);
    return {
      type: "oauth",
      ...(oauthClientId ? { oauthClientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(scopes ? { scopes } : {}),
      ...(callbackPort !== undefined ? { callbackPort } : {})
    };
  }
  if (source?.type === "headers") {
    return { type: "headers" };
  }
  if (source?.type === "none") {
    return headers && Object.keys(headers).length > 0 ? { type: "headers" } : { type: "none" };
  }
  if (headers && Object.keys(headers).length > 0) {
    return { type: "headers" };
  }
  return { type: "none" };
}

function mergeKeyValueMap(
  input: McpKeyValuePatchEntry[] | Record<string, string> | undefined,
  existing: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (input === undefined) return existing ? { ...existing } : undefined;
  const out: Record<string, string> = {};
  if (Array.isArray(input)) {
    for (const entry of input) {
      const key = typeof entry?.key === "string" ? entry.key.trim() : "";
      if (!key) continue;
      if (entry.keepExisting && existing && Object.hasOwn(existing, key)) {
        out[key] = existing[key]!;
      } else if (typeof entry.value === "string") {
        out[key] = entry.value;
      } else if (existing && Object.hasOwn(existing, key)) {
        out[key] = existing[key]!;
      }
    }
  } else if (input && typeof input === "object") {
    for (const [rawKey, rawVal] of Object.entries(input)) {
      const key = rawKey.trim();
      if (!key) continue;
      if (typeof rawVal !== "string") throw new McpRefusal(`Value for "${key}" must be a string.`, 400);
      out[key] = rawVal;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateAndBuildConfig(
  transport: McpTransport,
  input: {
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
  },
  existing?: McpServerConfig
): McpServerConfig {
  if (!MCP_TRANSPORTS.includes(transport)) {
    throw new McpRefusal(`Unsupported MCP transport "${String(transport)}". Use "stdio" or "http".`, 400);
  }
  const description = input.description !== undefined
    ? input.description.trim().slice(0, MCP_DESCRIPTION_MAX_CHARS)
    : (existing?.description ?? "");
  const scopes = normalizeScopes(input.scopes, existing?.scopes ?? DEFAULT_MCP_SCOPES);
  const disabledTools = normalizeDisabledTools(input.disabledTools, existing?.disabledTools ?? []);
  const timeoutMs = normalizeTimeoutMs(input.timeoutMs, existing?.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS);

  if (transport === "stdio") {
    const command = (input.command !== undefined ? input.command : (existing?.command ?? "")).trim();
    if (!command) throw new McpRefusal("stdio MCP servers require a command.", 400);
    const args = normalizeArgs(input.args, existing?.args ?? []);
    const cwd = (input.cwd !== undefined ? input.cwd : (existing?.cwd ?? "")).trim();
    const env = mergeKeyValueMap(input.env, existing?.env);
    return {
      ...(description ? { description } : {}),
      command,
      args,
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      auth: { type: "none" },
      scopes,
      disabledTools,
      timeoutMs
    };
  }

  const url = (input.url !== undefined ? input.url : (existing?.url ?? "")).trim();
  if (!isValidHttpUrl(url)) {
    throw new McpRefusal("HTTP MCP servers require a valid http:// or https:// URL.", 400);
  }
  const headers = mergeKeyValueMap(input.headers, existing?.headers);
  const proxy = (input.proxy !== undefined ? input.proxy : (existing?.proxy ?? "")).trim();
  const auth = normalizeAuth(input.auth, "http", headers, existing?.auth);
  return {
    ...(description ? { description } : {}),
    url,
    ...(headers ? { headers } : {}),
    ...(proxy ? { proxy } : {}),
    auth,
    scopes,
    disabledTools,
    timeoutMs
  };
}

function parseRow(row: RawMcpRow): StoredMcpServer {
  let config: McpServerConfig;
  try {
    const parsed = JSON.parse(row.config_json) as Partial<McpServerConfig>;
    config = {
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.command ? { command: parsed.command } : {}),
      ...(Array.isArray(parsed.args) ? { args: parsed.args } : {}),
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
      ...(parsed.env ? { env: parsed.env } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(parsed.headers ? { headers: parsed.headers } : {}),
      ...(parsed.proxy ? { proxy: parsed.proxy } : {}),
      auth: parsed.auth ?? (row.transport === "http" && parsed.headers && Object.keys(parsed.headers).length > 0 ? { type: "headers" } : { type: "none" }),
      scopes: Array.isArray(parsed.scopes) ? normalizeScopes(parsed.scopes, DEFAULT_MCP_SCOPES) : [...DEFAULT_MCP_SCOPES],
      disabledTools: Array.isArray(parsed.disabledTools) ? parsed.disabledTools : [],
      timeoutMs: typeof parsed.timeoutMs === "number" ? parsed.timeoutMs : DEFAULT_MCP_TIMEOUT_MS
    };
  } catch {
    config = { auth: { type: "none" }, scopes: [...DEFAULT_MCP_SCOPES], disabledTools: [], timeoutMs: DEFAULT_MCP_TIMEOUT_MS };
  }

  let cachedTools: McpCachedToolDto[] = [];
  if (row.cached_tools_json) {
    try {
      const parsed = JSON.parse(row.cached_tools_json);
      if (Array.isArray(parsed)) cachedTools = parsed as McpCachedToolDto[];
    } catch {
      cachedTools = [];
    }
  }

  return {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    enabled: row.enabled === 1,
    transport: row.transport === "http" ? "http" : "stdio",
    config,
    configRevision: row.config_revision,
    cachedTools,
    lastCheckedAt: row.last_checked_at,
    lastError: row.last_error,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class McpStore {
  constructor(private readonly db: Database) {}

  list(): StoredMcpServer[] {
    const rows = this.db
      .prepare(`select * from mcp_servers order by sort_order asc, created_at asc`)
      .all() as RawMcpRow[];
    return rows.map(parseRow);
  }

  getById(id: string): StoredMcpServer | null {
    const row = this.db.prepare(`select * from mcp_servers where id = ?`).get(id) as RawMcpRow | null;
    return row ? parseRow(row) : null;
  }

  getByName(name: string): StoredMcpServer | null {
    const key = normalizeMcpNameKey(name);
    const row = this.db.prepare(`select * from mcp_servers where name_key = ?`).get(key) as RawMcpRow | null;
    return row ? parseRow(row) : null;
  }

  create(input: McpServerWriteInput): StoredMcpServer {
    const name = input.name.normalize("NFC").trim();
    if (!isValidMcpName(name)) {
      throw new McpRefusal("MCP server name must be 1 to 60 characters without line breaks.", 400);
    }
    const nameKey = normalizeMcpNameKey(name);
    if (this.getByName(name)) {
      throw new McpRefusal(`An MCP server named "${name}" already exists.`, 409);
    }
    const config = validateAndBuildConfig(input.transport, input);
    const now = new Date().toISOString();
    const id = newId("mcp");
    const maxOrder = (this.db.prepare(`select coalesce(max(sort_order), -1) as m from mcp_servers`).get() as { m: number }).m;
    const enabled = input.enabled !== false ? 1 : 0;

    this.db.prepare(`
      insert into mcp_servers (
        id, name, name_key, enabled, transport, config_json,
        cached_tools_json, last_checked_at, last_error, sort_order, created_at, updated_at
      ) values (?1, ?2, ?3, ?4, ?5, ?6, null, null, null, ?7, ?8, ?8)
    `).run(id, name, nameKey, enabled, input.transport, JSON.stringify(config), maxOrder + 1, now);

    return this.getById(id)!;
  }

  createMany(inputs: readonly McpServerWriteInput[]): StoredMcpServer[] {
    const seen = new Set<string>();
    for (const input of inputs) {
      const name = input.name.normalize("NFC").trim();
      if (!isValidMcpName(name)) {
        throw new McpRefusal(`Invalid MCP server name "${input.name}".`, 400);
      }
      const key = normalizeMcpNameKey(name);
      if (seen.has(key)) throw new McpRefusal(`Duplicate server "${name}" in import.`, 400);
      seen.add(key);
      if (this.getByName(name)) {
        throw new McpRefusal(`An MCP server named "${name}" already exists.`, 409);
      }
      // Pre-validate every entry before starting writes.
      validateAndBuildConfig(input.transport, input);
    }
    const run = this.db.transaction(() => inputs.map((input) => this.create(input)));
    return run();
  }

  update(id: string, patch: McpServerPatchInput): {
    server: StoredMcpServer;
    connectionChanged: boolean;
    oauthInvalidated: boolean;
  } {
    const existing = this.getById(id);
    if (!existing) throw new McpRefusal(`MCP server "${id}" not found.`, 404);

    const nextName = patch.name !== undefined ? patch.name.normalize("NFC").trim() : existing.name;
    if (!isValidMcpName(nextName)) {
      throw new McpRefusal("MCP server name must be 1 to 60 characters without line breaks.", 400);
    }
    const nextNameKey = normalizeMcpNameKey(nextName);
    if (nextNameKey !== existing.nameKey) {
      const conflict = this.getByName(nextName);
      if (conflict && conflict.id !== id) {
        throw new McpRefusal(`An MCP server named "${nextName}" already exists.`, 409);
      }
    }

    const nextTransport = patch.transport ?? existing.transport;
    const nextConfig = validateAndBuildConfig(
      nextTransport,
      patch,
      nextTransport === existing.transport ? existing.config : {
        description: existing.config.description,
        scopes: existing.config.scopes,
        disabledTools: existing.config.disabledTools,
        timeoutMs: existing.config.timeoutMs
      }
    );
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;

    const existingAuth = existing.config.auth ?? { type: "none" };
    const nextAuth = nextConfig.auth ?? { type: "none" };
    const oauthCredentialsChanged =
      existingAuth.type !== nextAuth.type ||
      (existingAuth.type === "oauth" &&
        nextAuth.type === "oauth" &&
        ((existingAuth.oauthClientId ?? "") !== (nextAuth.oauthClientId ?? "") ||
          (existingAuth.clientSecret ?? "") !== (nextAuth.clientSecret ?? "") ||
          JSON.stringify(existingAuth.scopes ?? []) !== JSON.stringify(nextAuth.scopes ?? [])));
    const oauthInvalidated =
      nextTransport !== existing.transport ||
      nextConfig.url !== existing.config.url ||
      oauthCredentialsChanged;

    const discoveryInvalidated =
      oauthInvalidated ||
      nextConfig.command !== existing.config.command ||
      JSON.stringify(nextConfig.args ?? []) !== JSON.stringify(existing.config.args ?? []) ||
      nextConfig.cwd !== existing.config.cwd ||
      JSON.stringify(nextConfig.env ?? {}) !== JSON.stringify(existing.config.env ?? {}) ||
      JSON.stringify(nextConfig.headers ?? {}) !== JSON.stringify(existing.config.headers ?? {}) ||
      nextConfig.proxy !== existing.config.proxy;
    const connectionChanged = discoveryInvalidated || nextEnabled !== existing.enabled;

    const now = new Date().toISOString();
    this.db.prepare(`
      update mcp_servers
      set name = ?2,
          name_key = ?3,
          enabled = ?4,
          transport = ?5,
          config_json = ?6,
          config_revision = config_revision + 1,
          cached_tools_json = case when ?7 = 1 then null else cached_tools_json end,
          last_checked_at = case when ?7 = 1 then null else last_checked_at end,
          last_error = case when ?7 = 1 then null else last_error end,
          updated_at = ?8
      where id = ?1
    `).run(
      id,
      nextName,
      nextNameKey,
      nextEnabled ? 1 : 0,
      nextTransport,
      JSON.stringify(nextConfig),
      discoveryInvalidated ? 1 : 0,
      now
    );

    if (oauthInvalidated) {
      this.db.prepare(`delete from mcp_oauth_state where server_id = ?`).run(id);
    }

    return { server: this.getById(id)!, connectionChanged, oauthInvalidated };
  }

  remove(id: string): StoredMcpServer {
    const existing = this.getById(id);
    if (!existing) throw new McpRefusal(`MCP server "${id}" not found.`, 404);
    this.db.prepare(`delete from mcp_oauth_state where server_id = ?`).run(id);
    this.db.prepare(`delete from mcp_servers where id = ?`).run(id);
    return existing;
  }

  recordProbeResult(
    id: string,
    result: {
      tools?: readonly McpCachedToolDto[];
      lastCheckedAt: string;
      lastError: string | null;
      /** When set, skips writing if the server configuration changed while probing. */
      expectedConfigRevision?: number;
    }
  ): StoredMcpServer | null {
    const existing = this.getById(id);
    if (!existing) return null;
    if (result.expectedConfigRevision !== undefined && existing.configRevision !== result.expectedConfigRevision) {
      return existing;
    }
    const expectedRev = result.expectedConfigRevision ?? null;
    if (result.tools !== undefined) {
      this.db.prepare(`
        update mcp_servers
        set cached_tools_json = ?2, last_checked_at = ?3, last_error = ?4
        where id = ?1 and (?5 is null or config_revision = ?5)
      `).run(id, JSON.stringify(result.tools), result.lastCheckedAt, result.lastError, expectedRev);
    } else {
      // A failed probe records the error without stamping `last_checked_at`, so
      // an empty catalog from an initial failure is never mistaken for a fresh discovery.
      this.db.prepare(`
        update mcp_servers
        set last_error = ?2
        where id = ?1 and (?3 is null or config_revision = ?3)
      `).run(id, result.lastError, expectedRev);
    }
    return this.getById(id);
  }
}
