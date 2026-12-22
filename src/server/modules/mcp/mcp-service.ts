import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  parseMcpServersImportJson,
  sanitizeMcpKeyValueMap,
  type McpAuthConfigDto,
  type McpCachedToolDto,
  type McpImportResponseDto,
  type McpOAuthCancelResponseDto,
  type McpOAuthSessionStatusDto,
  type McpOAuthStartResponseDto,
  type McpScope,
  type McpServerDto,
  type McpServerPatchInput,
  type McpServerTestResponseDto,
  type McpServerWriteInput
} from "../../../shared/mcp.js";
import { errorText } from "../../../shared/error-text.js";
import { McpClientManager } from "./mcp-client-manager.js";
import type { McpOAuthManager } from "./mcp-oauth.js";
import { McpRefusal, McpStore, type StoredMcpServer } from "./mcp-store.js";

export interface McpScopedServerSummary {
  name: string;
  description: string;
  transport: "stdio" | "http";
  status: "idle" | "connected" | "error";
  enabledToolsCount: number | null;
  lastError: string | null;
}

export interface McpScopedToolListing {
  server: string;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
}

export interface McpToolExecutionOutput {
  isError: boolean;
  text: string;
  images: Array<{ mimeType: string; data: string }>;
}

export class McpService {
  constructor(
    private readonly store: McpStore,
    private readonly clients: McpClientManager,
    private readonly oauth?: McpOAuthManager
  ) {
    this.oauth?.setLifecycleHooks({
      toDto: (row) => this.toDto(row),
      onInvalidateConnection: (serverId) => this.clients.invalidate(serverId),
      onAuthenticated: async (serverId) => {
        await this.clients.invalidate(serverId);
        try {
          const probe = await this.test(serverId);
          return probe.server;
        } catch {
          const latest = this.store.getById(serverId);
          if (!latest) throw new McpRefusal(`MCP server "${serverId}" not found.`, 404);
          return this.toDto(latest);
        }
      }
    });
  }

  private sanitizeAuth(row: StoredMcpServer): McpAuthConfigDto {
    const auth = row.config.auth ?? { type: "none" };
    if (auth.type !== "oauth") return auth;
    return {
      type: "oauth",
      ...(auth.oauthClientId ? { oauthClientId: auth.oauthClientId } : {}),
      ...(auth.scopes && auth.scopes.length > 0 ? { scopes: [...auth.scopes] } : {}),
      ...(auth.callbackPort !== undefined ? { callbackPort: auth.callbackPort } : {})
    };
  }

  toDto(row: StoredMcpServer): McpServerDto {
    const oauthDto = this.oauth?.statusDtoOf(row);
    return {
      id: row.id,
      name: row.name,
      enabled: row.enabled,
      transport: row.transport,
      description: row.config.description ?? "",
      ...(row.transport === "stdio"
        ? {
            command: row.config.command ?? "",
            args: row.config.args ?? [],
            ...(row.config.cwd ? { cwd: row.config.cwd } : {})
          }
        : {
            url: row.config.url ?? ""
          }),
      env: sanitizeMcpKeyValueMap(row.config.env),
      headers: sanitizeMcpKeyValueMap(row.config.headers),
      proxy: row.config.proxy ?? "",
      auth: this.sanitizeAuth(row),
      ...(oauthDto ? { oauth: oauthDto } : {}),
      scopes: [...row.config.scopes],
      disabledTools: [...row.config.disabledTools],
      timeoutMs: row.config.timeoutMs,
      status: this.clients.statusOf(row),
      cachedTools: row.cachedTools,
      lastCheckedAt: row.lastCheckedAt,
      lastError: row.lastError,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  list(): McpServerDto[] {
    return this.store.list().map((row) => this.toDto(row));
  }

  create(input: McpServerWriteInput): McpServerDto {
    return this.toDto(this.store.create(input));
  }

  importJson(rawJson: string): McpImportResponseDto {
    let parsed;
    try {
      parsed = parseMcpServersImportJson(rawJson);
    } catch (err) {
      throw new McpRefusal(errorText(err), 400);
    }
    const created = this.store.createMany(parsed.entries);
    return {
      imported: created.map((row) => this.toDto(row)),
      servers: this.list()
    };
  }

  async update(id: string, patch: McpServerPatchInput): Promise<McpServerDto> {
    const { server, connectionChanged, oauthInvalidated } = this.store.update(id, patch);
    if (oauthInvalidated || connectionChanged) {
      this.oauth?.cancelForServer(id);
    }
    if (connectionChanged) {
      await this.clients.invalidate(id);
    }
    return this.toDto(server);
  }

  async remove(id: string): Promise<void> {
    // Cancel pending logins and remove the database row first so no concurrent
    // call can open a replacement connection while shutting down.
    this.oauth?.cancelForServer(id);
    this.store.remove(id);
    await this.clients.invalidate(id);
  }

  async startOAuthLogin(id: string, opts: { openBrowser?: boolean } = {}): Promise<McpOAuthStartResponseDto> {
    if (!this.oauth) throw new McpRefusal("OAuth 2.1 support is not enabled on this server.", 400);
    return await this.oauth.startLogin(id, opts);
  }

  getOAuthLoginStatus(requestId: string): McpOAuthSessionStatusDto | null {
    return this.oauth?.getLoginStatus(requestId) ?? null;
  }

  async completeOAuthLogin(requestId: string, callbackUrl: string): Promise<McpOAuthSessionStatusDto> {
    if (!this.oauth) throw new McpRefusal("OAuth 2.1 support is not enabled on this server.", 400);
    return await this.oauth.completeLogin(requestId, callbackUrl);
  }

  cancelOAuthLogin(requestId: string): McpOAuthCancelResponseDto {
    if (!this.oauth) return { cancelled: false, notFound: true };
    return this.oauth.cancelLogin(requestId);
  }

  async logoutOAuth(id: string): Promise<McpServerDto> {
    if (!this.oauth) throw new McpRefusal("OAuth 2.1 support is not enabled on this server.", 400);
    await this.oauth.logout(id);
    const latest = this.store.getById(id);
    if (!latest) throw new McpRefusal(`MCP server "${id}" not found.`, 404);
    return this.toDto(latest);
  }

  async test(id: string, opts: { signal?: AbortSignal } = {}): Promise<McpServerTestResponseDto> {
    const server = this.store.getById(id);
    if (!server) throw new McpRefusal(`MCP server "${id}" not found.`, 404);
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    try {
      const tools = await this.clients.listTools(server, { signal: opts.signal, forceFresh: true });
      const updated = this.store.recordProbeResult(id, {
        tools,
        lastCheckedAt: checkedAt,
        lastError: null,
        expectedConfigRevision: server.configRevision
      }) ?? server;
      return {
        ok: true,
        server: this.toDto(updated),
        toolCount: tools.length,
        latencyMs: Date.now() - startedAt
      };
    } catch (err) {
      const message = errorText(err);
      const updated = this.store.recordProbeResult(id, {
        lastCheckedAt: checkedAt,
        lastError: message,
        expectedConfigRevision: server.configRevision
      }) ?? server;
      return {
        ok: false,
        server: this.toDto(updated),
        toolCount: updated.cachedTools.length,
        latencyMs: Date.now() - startedAt,
        error: message
      };
    }
  }

  // ==================== Agent runtime scoped operations ====================

  hasEnabledForScope(scope: McpScope): boolean {
    return this.store.list().some((row) => row.enabled && row.config.scopes.includes(scope));
  }

  listForScope(scope: McpScope): McpScopedServerSummary[] {
    return this.store
      .list()
      .filter((row) => row.enabled && row.config.scopes.includes(scope))
      .map((row) => {
        const disabled = new Set(row.config.disabledTools);
        const enabledToolsCount = row.lastCheckedAt !== null && row.lastError === null
          ? row.cachedTools.filter((t) => !disabled.has(t.name)).length
          : null;
        return {
          name: row.name,
          description: row.config.description ?? "",
          transport: row.transport,
          status: this.clients.statusOf(row),
          enabledToolsCount,
          lastError: row.lastError
        };
      });
  }

  private resolveScopedServer(scope: McpScope, serverName: string): StoredMcpServer {
    const trimmed = serverName.trim();
    if (!trimmed) throw new Error("Provide a `server` name (call `list_servers` to see available servers).");
    const server = this.store.getByName(trimmed);
    if (!server || !server.enabled || !server.config.scopes.includes(scope)) {
      const available = this.listForScope(scope).map((s) => s.name);
      const hint = available.length > 0 ? ` Available servers: ${available.join(", ")}.` : " No MCP servers are enabled for this scope.";
      throw new Error(`MCP server "${trimmed}" is not available.${hint}`);
    }
    return server;
  }

  async listToolsForScope(
    scope: McpScope,
    serverName: string,
    opts: { query?: string; refresh?: boolean; signal?: AbortSignal } = {}
  ): Promise<McpScopedToolListing> {
    const server = this.resolveScopedServer(scope, serverName);
    let tools: McpCachedToolDto[] = server.cachedTools;
    if (opts.refresh || server.lastCheckedAt === null || server.lastError !== null) {
      const checkedAt = new Date().toISOString();
      try {
        tools = await this.clients.listTools(server, { signal: opts.signal, forceFresh: opts.refresh });
        this.store.recordProbeResult(server.id, {
          tools,
          lastCheckedAt: checkedAt,
          lastError: null,
          expectedConfigRevision: server.configRevision
        });
      } catch (err) {
        this.store.recordProbeResult(server.id, {
          lastCheckedAt: checkedAt,
          lastError: errorText(err),
          expectedConfigRevision: server.configRevision
        });
        throw err;
      }
    }
    const disabled = new Set(server.config.disabledTools);
    const q = opts.query?.trim().toLowerCase() ?? "";
    const filtered = tools
      .filter((t) => !disabled.has(t.name))
      .filter((t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: structuredClone(t.inputSchema ?? { type: "object", properties: {} })
      }));
    return { server: server.name, tools: filtered };
  }

  async callForScope(
    scope: McpScope,
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal } = {}
  ): Promise<McpToolExecutionOutput> {
    const server = this.resolveScopedServer(scope, serverName);
    const cleanTool = toolName.trim();
    if (!cleanTool) throw new Error("Provide a `tool` name (call `list_tools` first).");
    if (server.config.disabledTools.includes(cleanTool)) {
      throw new Error(`Tool "${cleanTool}" on MCP server "${server.name}" is disabled in Settings.`);
    }
    const result = await this.clients.callTool(server, cleanTool, args, { signal: opts.signal });
    return formatCallToolResult(result);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([
      this.clients.dispose(),
      this.oauth?.dispose()
    ]);
  }
}

function formatCallToolResult(result: CallToolResult): McpToolExecutionOutput {
  const parts: string[] = [];
  const images: Array<{ mimeType: string; data: string }> = [];

  for (const item of result.content ?? []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
      images.push({ mimeType: item.mimeType, data: item.data });
      parts.push(`[image: ${item.mimeType}]`);
    } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
      const res = item.resource as { uri?: string; text?: string };
      if (typeof res.text === "string") {
        parts.push(res.uri ? `[resource ${res.uri}]\n${res.text}` : res.text);
      } else if (res.uri) {
        parts.push(`[resource: ${res.uri}]`);
      }
    } else {
      try {
        parts.push(JSON.stringify(item));
      } catch {
        parts.push(String(item));
      }
    }
  }

  if (result.structuredContent !== undefined) {
    try {
      const compactStructured = JSON.stringify(result.structuredContent);
      const alreadyRepresented = parts.some((part) => {
        try {
          return JSON.stringify(JSON.parse(part)) === compactStructured;
        } catch {
          return false;
        }
      });
      if (!alreadyRepresented) {
        parts.push(JSON.stringify(result.structuredContent, null, 2));
      }
    } catch {
      if (parts.length === 0) parts.push(String(result.structuredContent));
    }
  }

  return {
    isError: Boolean(result.isError),
    text: parts.join("\n").trim() || (result.isError ? "MCP tool returned an error." : "(empty result)"),
    images
  };
}
