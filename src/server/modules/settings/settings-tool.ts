import type { ToolDefinition } from "../agent/tool-registry.js";
import type { SettingsService } from "./settings-service.js";
import type { AppSettingsStore } from "./app-settings-store.js";
import type { SecretStore } from "../secrets/secret-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import { errorText } from "../../../shared/error-text.js";
import { isRecord } from "../../../shared/guards.js";
import {
  isValidProviderProxy,
  type ProviderSettings,
  type SettingsConfigPayload
} from "../../../shared/settings.js";
import { isSecretName } from "../../../shared/secrets.js";
import { redactSecrets } from "../../platform/text/text.js";
import { ProviderInUseError } from "./provider-references.js";
import type { ProviderModelsResult } from "./provider-models.js";
import type { AcpProviderQuotaEntry, ProviderCheckResult } from "../../../shared/api-contracts.js";
import { SEARCH_KINDS } from "../web/kinds/index.js";
import { CHANNEL_KINDS } from "../notifications/channels/index.js";
import type { McpService } from "../mcp/mcp-service.js";
import { createMcpSchema, formatMcpValidationError, patchMcpSchema } from "../mcp/mcp-schemas.js";
import {
  MCP_SECRET_REF_RE,
  extractSecretRefs,
  isPureSecretRefValue,
  isSensitiveMcpKey,
  normalizeMcpNameKey,
  type McpServerDto,
  type McpServerPatchInput,
  type McpServerWriteInput
} from "../../../shared/mcp.js";
import {
  SETTINGS_TOOL,
  settingsToolParams,
  type SettingsToolInput,
  type SettingsToolSection
} from "./settings-tool-schema.js";

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PINNED_REF_LENGTH = 512;
const PURE_SECRET_REF_ONLY_RE = /^\{\{secret:[A-Za-z0-9._-]+\}\}$/;
const EXPLICIT_SECRET_ARG_FLAG_RE = /^--?(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|bearer[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|token|client[_-]?secret|secret|password|passwd|pwd|auth|authorization|bearer|cred|credential|credentials|cookie|cookies|u|user)$/i;
const HEADER_ARG_FLAG_RE = /^--?(?:h|header)$/i;
const SECRET_REF_PLACEHOLDER_RE = /^__MANDATE_SECRET_REF_\d+__$/;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const EMBEDDED_URI_RE = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>)]+/g;

const SETTINGS_TOOL_DESCRIPTION = [
  "Read or change Mandate settings, providers, routing, pinned models, external MCP servers, and quotas. Actions:",
  "- `get`: read redacted settings (optional `section`; default `all`).",
  "- `update`: apply partial `patch` (hot-reloads except `server.host`/`port`). Use `secretRefs` for secret paths.",
  "- `create_provider` / `update_provider` / `delete_provider`: manage providers (`providerId` = `prv_…` or unique display name). Pass `apiKeySecret`/`proxySecret` inside `provider`. On `update_provider`, prefer `upsertModels`/`removeModels` for incremental model edits (omit `input` on new chat models to keep default `[\"text\", \"image\"]`).",
  "- `list_models` / `probe_models` / `check_provider`: list models (`refresh` for live), probe an unsaved `provider`, or test `providerId`.",
  "- `create_mcp` / `update_mcp` / `delete_mcp` / `check_mcp`: manage external MCP servers (`mcpId` = `mcp_…` or unique name). Use `{{secret:name}}` for sensitive headers/env/OAuth `clientSecret`, or omit credentials so the user enters secrets or finishes OAuth 2.1 sign-in in Settings UI.",
  "- `set_pinned_models`: toggle one (`modelRef` + `pin`) or replace full `pinned` list.",
  "- `quotas`: inspect ACP / Cindy / OpenCode Go quotas (optional `providerId`, `refresh`).",
  "Guardrails: never ask for plaintext keys/passwords in chat — save via `secrets` (`ask`) and reference by name. High-risk edits (`delete_provider`, `delete_mcp`, `server.host`/`port`, disabling/editing `toolReviewEnabled`/`toolReviewRules`) require explicit user confirmation (`confirmedByUser: true`). OAuth 2.1 / Codex / Cindy browser sign-ins and DB VACUUM stay in Settings UI. Load the `mandate-settings` skill before unfamiliar or multi-field edits."
].join("\n");

export interface SettingsToolDeps {
  settingsService: SettingsService;
  appSettingsStore?: Pick<AppSettingsStore, "getPinnedModels" | "setPinnedModel" | "setPinnedModels">;
  secretStore?: Pick<SecretStore, "readValue">;
  mcpService?: Pick<McpService, "list" | "create" | "update" | "remove" | "test">;
  /** Resolves extra model refs (`providerId/modelId`) actively serving the
   *  invoking thread — e.g. manual composer override and sticky automatic
   *  fallback — so provider updates protect them alongside `agent.personalModel`. */
  getThreadModelRefs?: (threadId: string) => readonly string[];
  sse?: Pick<AgentSseEmitter, "emit">;
}

function isSecretRefPlaceholder(value: string): boolean {
  return SECRET_REF_PLACEHOLDER_RE.test(value.trim());
}

function maskValidSecretRefs(text: string): { masked: string; refs: string[] } {
  const refs: string[] = [];
  const masked = text.replace(MCP_SECRET_REF_RE, (full, name: string) => {
    if (!isSecretName(name)) return full;
    const index = refs.length;
    refs.push(full);
    return `__MANDATE_SECRET_REF_${index}__`;
  });
  return { masked, refs };
}

function unmaskSecretRefs(text: string, refs: readonly string[]): string {
  let out = text;
  for (let i = 0; i < refs.length; i++) {
    out = out.split(`__MANDATE_SECRET_REF_${i}__`).join(refs[i]!);
  }
  return out;
}

function hasEmbeddedUrlCredentials(raw: string, opts: { allowSecretRefPlaceholders?: boolean } = {}): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const allowRef = opts.allowSecretRefPlaceholders === true;
  const isSafeRef = (value: string) => allowRef && isSecretRefPlaceholder(value);
  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      if (!isSafeRef(parsed.password)) return true;
    } else if (parsed.username && !isSafeRef(parsed.username)) {
      return true;
    }
    for (const [key, value] of parsed.searchParams.entries()) {
      if (value.trim() && !isSafeRef(value) && (isSensitiveMcpKey(key) || redactSecrets(value) !== value)) {
        return true;
      }
    }
    if (parsed.hash && redactSecrets(parsed.hash) !== parsed.hash) return true;
    return false;
  } catch {
    return false;
  }
}

function hasEmbeddedProxyCredentials(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "direct") return false;
  return hasEmbeddedUrlCredentials(trimmed);
}

function stripUrlCredentials(raw: string, opts: { preserveSecretRefPlaceholders?: boolean } = {}): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "direct") return trimmed;
  const preserveRef = opts.preserveSecretRefPlaceholders === true;
  const isSafeRef = (value: string) => preserveRef && isSecretRefPlaceholder(value);
  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      if (!isSafeRef(parsed.password)) {
        parsed.username = "";
        parsed.password = "";
      }
    } else if (parsed.username && !isSafeRef(parsed.username)) {
      parsed.username = "";
    }
    const REDACTED_SENTINEL = "__MANDATE_REDACTED_URL_PART__";
    let hasSensitiveQuery = false;
    for (const [key, value] of parsed.searchParams.entries()) {
      if (value && !isSafeRef(value) && (isSensitiveMcpKey(key) || redactSecrets(value) !== value)) {
        hasSensitiveQuery = true;
        break;
      }
    }
    if (hasSensitiveQuery) {
      const rebuilt = new URLSearchParams();
      for (const [key, value] of parsed.searchParams.entries()) {
        rebuilt.append(
          key,
          value && !isSafeRef(value) && (isSensitiveMcpKey(key) || redactSecrets(value) !== value)
            ? REDACTED_SENTINEL
            : value
        );
      }
      parsed.search = rebuilt.toString();
    }
    const sanitizedPath = redactSecrets(parsed.pathname);
    if (sanitizedPath !== parsed.pathname) {
      parsed.pathname = sanitizedPath.replaceAll("[REDACTED]", REDACTED_SENTINEL);
    }
    if (parsed.hash) {
      const sanitizedHash = redactSecrets(parsed.hash.slice(1));
      if (sanitizedHash !== parsed.hash.slice(1)) {
        parsed.hash = `#${sanitizedHash.replaceAll("[REDACTED]", REDACTED_SENTINEL)}`;
      }
    }
    return parsed.toString()
      .replace(/\/$/, trimmed.endsWith("/") ? "/" : "")
      .split(REDACTED_SENTINEL)
      .join("[REDACTED]");
  } catch {
    return redactSecrets(trimmed);
  }
}

function cloneJson<T>(value: T): T {
  return structuredClone(value);
}

/** Resolves a `prv_…` ID or unique case-insensitive display name to a provider ID. */
function resolveProviderId(
  requested: string,
  providers: Record<string, ProviderSettings>
): { ok: true; id: string } | { ok: false; error: string } {
  const trimmed = requested.trim();
  if (!trimmed) return { ok: false, error: "providerId is required." };
  if (Object.hasOwn(providers, trimmed)) return { ok: true, id: trimmed };
  const lowered = trimmed.toLowerCase();
  const matches = Object.entries(providers).filter(
    ([, cfg]) => (cfg.name ?? "").trim().toLowerCase() === lowered
  );
  if (matches.length === 1) return { ok: true, id: matches[0]![0] };
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Multiple providers match "${trimmed}": ${matches.map(([id, cfg]) => `${cfg.name} (${id})`).join(", ")}. Pass the exact providerId.`
    };
  }
  const available = Object.entries(providers).map(([id, cfg]) => `${cfg.name} (${id})`);
  return {
    ok: false,
    error: available.length > 0
      ? `Provider "${trimmed}" was not found. Configured providers: ${available.join(", ")}.`
      : `Provider "${trimmed}" was not found (no providers are configured yet).`
  };
}

function recordResolvedSecret(secretValue: string, resolvedSecrets: Set<string>): void {
  const trimmed = secretValue.trim();
  if (trimmed.length >= 4) resolvedSecrets.add(trimmed);
  try {
    const parsed = new URL(trimmed);
    if (parsed.password && parsed.password.length >= 4) {
      resolvedSecrets.add(parsed.password);
      try {
        const decoded = decodeURIComponent(parsed.password);
        if (decoded.length >= 4) resolvedSecrets.add(decoded);
      } catch {
        // leave encoded password
      }
    }
    if (parsed.username && parsed.username.length >= 4) {
      resolvedSecrets.add(parsed.username);
    }
  } catch {
    // not a URL
  }
}

function sanitizeText(text: string, resolvedSecrets: ReadonlySet<string>): string {
  let out = text;
  if (resolvedSecrets.size > 0) {
    const sorted = [...resolvedSecrets].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  return redactSecrets(out);
}

function sanitizeModelsResult(
  result: ProviderModelsResult,
  resolvedSecrets: ReadonlySet<string>
): Omit<ProviderModelsResult, "kiloApis" | "cindyApisChanged"> {
  const { kiloApis: _kiloApis, cindyApisChanged: _cindyApisChanged, failure, ...rest } = result;
  return {
    ...rest,
    ...(failure
      ? {
          failure: {
            ...failure,
            message: sanitizeText(failure.message, resolvedSecrets)
          }
        }
      : {})
  };
}

function sanitizeCheckResult(
  result: ProviderCheckResult,
  resolvedSecrets: ReadonlySet<string>
): ProviderCheckResult {
  if (result.result !== "failed") return result;
  return {
    ...result,
    message: sanitizeText(result.message, resolvedSecrets)
  };
}

function sanitizeQuotaEntry(
  entry: AcpProviderQuotaEntry,
  resolvedSecrets: ReadonlySet<string>
): AcpProviderQuotaEntry {
  if (entry.status !== "error") return entry;
  return {
    ...entry,
    error: sanitizeText(entry.error, resolvedSecrets)
  };
}

const SENSITIVE_CLI_FLAG_RE = /^--?(?:[a-z0-9._-]*(?:key|token|secret|pass|pwd|auth|cred|cookie|header|proxy|bearer)[a-z0-9._-]*|h|u|user|c|config)$/i;

/** Redacts credential-bearing CLI option/value pairs (both `--flag value` and
 *  `--flag=value`), credential-bearing URI arguments (any scheme), and
 *  pattern-based secrets. */
function redactCliArgs(args: readonly string[], flagRe: RegExp): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push("[REDACTED]");
      redactNext = false;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && arg.startsWith("-")) {
      const flag = arg.slice(0, eq);
      const val = arg.slice(eq + 1);
      if (flagRe.test(flag)) {
        out.push(`${flag}=[REDACTED]`);
        continue;
      }
      if (URI_SCHEME_RE.test(val.trim())) {
        out.push(`${flag}=${stripUrlCredentials(val)}`);
        continue;
      }
    }
    if (flagRe.test(arg)) {
      out.push(arg);
      redactNext = true;
      continue;
    }
    if (URI_SCHEME_RE.test(arg.trim())) {
      out.push(stripUrlCredentials(arg));
      continue;
    }
    out.push(sanitizeTextPreservingSecretRefs(arg, new Set()));
  }
  return out;
}

function redactAcpArgs(args: readonly string[]): string[] {
  return redactCliArgs(args, SENSITIVE_CLI_FLAG_RE);
}

/** Resolves an `mcp_…` ID or unique case-insensitive display name to an MCP server DTO. */
function resolveMcpServer(
  requested: string,
  servers: readonly McpServerDto[]
): { ok: true; server: McpServerDto } | { ok: false; error: string } {
  const trimmed = requested.trim();
  if (!trimmed) return { ok: false, error: "mcpId is required." };
  const exact = servers.find((server) => server.id === trimmed);
  if (exact) return { ok: true, server: exact };
  const key = normalizeMcpNameKey(trimmed);
  const matches = servers.filter((server) => normalizeMcpNameKey(server.name) === key);
  if (matches.length === 1) return { ok: true, server: matches[0]! };
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Multiple MCP servers match "${trimmed}": ${matches.map((s) => `${s.name} (${s.id})`).join(", ")}. Pass the exact mcpId.`
    };
  }
  const available = servers.map((s) => `${s.name} (${s.id})`);
  return {
    ok: false,
    error: available.length > 0
      ? `MCP server "${trimmed}" was not found. Configured MCP servers: ${available.join(", ")}.`
      : `MCP server "${trimmed}" was not found (no MCP servers are configured yet).`
  };
}

function isPureSecretRefOnly(value: string): boolean {
  const trimmed = value.trim();
  return PURE_SECRET_REF_ONLY_RE.test(trimmed) && extractSecretRefs(trimmed).length === 1;
}

/** Runs `sanitizeText` and scheme-agnostic URI credential stripping while
 *  preserving valid `{{secret:name}}` placeholders, which `redactSecrets`
 *  would otherwise corrupt on the `secret:` prefix. */
function sanitizeTextPreservingSecretRefs(
  text: string,
  resolvedSecrets: ReadonlySet<string>
): string {
  const { masked, refs } = maskValidSecretRefs(text);
  // Strip credentials from any URI (postgresql://, redis://, mongodb+srv://, https://, etc.)
  // before general text sanitization, preserving secret-ref placeholders inside URIs.
  const uriSanitized = masked.replace(EMBEDDED_URI_RE, (uri) =>
    stripUrlCredentials(uri, { preserveSecretRefPlaceholders: true })
  );
  // Only run `redactSecrets` on segments outside already-sanitized URIs so a
  // redacted query param like `?api_key=[REDACTED]&mode=fast` is not truncated.
  const uriHolders: string[] = [];
  const withUriHolders = uriSanitized.replace(EMBEDDED_URI_RE, (uri) => {
    const idx = uriHolders.length;
    uriHolders.push(uri);
    return `__MANDATE_URI_HOLDER_${idx}__`;
  });
  let out = sanitizeText(withUriHolders, resolvedSecrets);
  for (let i = 0; i < uriHolders.length; i++) {
    let uri = uriHolders[i]!;
    if (resolvedSecrets.size > 0) {
      const sorted = [...resolvedSecrets].sort((a, b) => b.length - a.length);
      for (const secret of sorted) {
        if (secret && uri.includes(secret)) {
          uri = uri.split(secret).join("[REDACTED]");
        }
      }
    }
    out = out.split(`__MANDATE_URI_HOLDER_${i}__`).join(uri);
  }
  return unmaskSecretRefs(out, refs);
}

function collectUriSecrets(raw: string, out: Set<string>): void {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "direct") return;
  try {
    const parsed = new URL(trimmed);
    if (parsed.password && !isSecretRefPlaceholder(parsed.password)) {
      recordResolvedSecret(parsed.password, out);
      try {
        recordResolvedSecret(decodeURIComponent(parsed.password), out);
      } catch {
        // leave encoded password
      }
    }
    if (parsed.username && !parsed.password && !isSecretRefPlaceholder(parsed.username)) {
      recordResolvedSecret(parsed.username, out);
    }
    for (const [key, value] of parsed.searchParams.entries()) {
      if (value && !isSecretRefPlaceholder(value) && (isSensitiveMcpKey(key) || redactSecrets(value) !== value)) {
        recordResolvedSecret(value, out);
      }
    }
  } catch {
    // not a valid URL
  }
}

const AUTH_SCHEME_TOKEN_RE = /^(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+(\S+)$/i;

function recordSensitiveArgSecret(raw: string, out: Set<string>): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  recordResolvedSecret(trimmed, out);
  const schemeMatch = AUTH_SCHEME_TOKEN_RE.exec(trimmed);
  if (schemeMatch?.[1]) recordResolvedSecret(schemeMatch[1], out);
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const rhs = trimmed.slice(colon + 1).trim();
    if (rhs) {
      recordResolvedSecret(rhs, out);
      const rhsScheme = AUTH_SCHEME_TOKEN_RE.exec(rhs);
      if (rhsScheme?.[1]) recordResolvedSecret(rhsScheme[1], out);
      for (const piece of rhs.split(/[;\s,]+/)) {
        const eq = piece.indexOf("=");
        if (eq > 0) recordResolvedSecret(piece.slice(eq + 1), out);
      }
    }
  }
}

/** Collects saved credential values from an MCP server's args, URLs, proxy,
 *  env, and headers so check errors and persisted `lastError` diagnostics never
 *  leak opaque CLI/URI secrets back to the model. */
function collectMcpServerSecrets(server: McpServerDto, out: Set<string>): void {
  if (server.url) collectUriSecrets(server.url, out);
  if (server.proxy) collectUriSecrets(server.proxy, out);
  if (Array.isArray(server.args)) {
    let nextIsSecret = false;
    for (const item of server.args) {
      if (nextIsSecret) {
        recordSensitiveArgSecret(item, out);
        nextIsSecret = false;
        continue;
      }
      const eq = item.indexOf("=");
      if (eq > 0 && item.startsWith("-")) {
        const flag = item.slice(0, eq);
        const val = item.slice(eq + 1);
        if (SENSITIVE_CLI_FLAG_RE.test(flag)) {
          recordSensitiveArgSecret(val, out);
          continue;
        }
        if (URI_SCHEME_RE.test(val.trim())) {
          collectUriSecrets(val, out);
          continue;
        }
      }
      if (SENSITIVE_CLI_FLAG_RE.test(item)) {
        nextIsSecret = true;
        continue;
      }
      if (URI_SCHEME_RE.test(item.trim())) {
        collectUriSecrets(item, out);
        continue;
      }
      for (const uri of item.match(EMBEDDED_URI_RE) ?? []) {
        collectUriSecrets(uri, out);
      }
    }
  }
  for (const entry of [...server.env, ...server.headers]) {
    if (!entry.value) continue;
    const { masked } = maskValidSecretRefs(entry.value);
    for (const uri of masked.match(EMBEDDED_URI_RE) ?? []) {
      collectUriSecrets(uri, out);
    }
  }
}

function redactMcpServerForTool(
  server: McpServerDto,
  resolvedSecrets: ReadonlySet<string>
): McpServerDto {
  const effectiveSecrets = new Set(resolvedSecrets);
  collectMcpServerSecrets(server, effectiveSecrets);
  const redactKvEntries = (entries: McpServerDto["headers"]) =>
    entries.map((entry) => ({
      ...entry,
      value: entry.value ? sanitizeTextPreservingSecretRefs(entry.value, effectiveSecrets) : entry.value
    }));
  return {
    ...server,
    ...(server.url !== undefined ? { url: stripUrlCredentials(server.url) } : {}),
    ...(server.args ? { args: redactCliArgs(server.args, SENSITIVE_CLI_FLAG_RE) } : {}),
    proxy: stripUrlCredentials(server.proxy),
    env: redactKvEntries(server.env),
    headers: redactKvEntries(server.headers),
    lastError: server.lastError ? sanitizeTextPreservingSecretRefs(server.lastError, effectiveSecrets) : null,
    ...(server.oauth
      ? {
          oauth: {
            ...server.oauth,
            lastError: server.oauth.lastError
              ? sanitizeTextPreservingSecretRefs(server.oauth.lastError, effectiveSecrets)
              : null
          }
        }
      : {})
  };
}

function inspectMcpKeyValueInput(
  raw: unknown,
  field: "headers" | "env",
  referencedSecrets: Set<string>
): void {
  if (raw === undefined) return;
  const checkPair = (key: string, value: unknown) => {
    if (typeof value !== "string") return;
    for (const ref of extractSecretRefs(value)) referencedSecrets.add(ref);
    const trimmed = value.trim();
    if (!trimmed) return;
    if (isSensitiveMcpKey(key) && !isPureSecretRefValue(trimmed)) {
      throw new Error(
        `Do not pass plaintext secret in \`${field}.${key}\`. Save it via \`secrets\` (\`ask\`) and reference it as \`{{secret:name}}\` (or \`Bearer {{secret:name}}\`), or omit this entry so the user can configure it in Settings -> MCP.`
      );
    }
    const { masked } = maskValidSecretRefs(trimmed);
    const uris = masked.match(EMBEDDED_URI_RE) ?? [];
    for (const uri of uris) {
      if (hasEmbeddedUrlCredentials(uri, { allowSecretRefPlaceholders: true })) {
        throw new Error(
          `Do not pass plaintext URI credentials in \`${field}.${key}\`. Replace the credential with \`{{secret:name}}\` or omit this entry so the user can configure it in Settings -> MCP.`
        );
      }
    }
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry) || typeof entry.key !== "string") continue;
      checkPair(entry.key, entry.value);
    }
    return;
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      checkPair(key, value);
    }
  }
}

/** Validates and normalizes an MCP `create_mcp` or `update_mcp` payload:
 *  blocks plaintext secrets & embedded credentials, preserves existing OAuth
 *  fields unless explicitly changed/cleared, and collects non-blocking warnings
 *  for referenced secrets that are not saved yet. */
function prepareMcpPayload<TMode extends "create" | "update">(
  mode: TMode,
  raw: Record<string, unknown>,
  existing: McpServerDto | undefined,
  secretStore: Pick<SecretStore, "readValue"> | undefined,
  resolvedSecrets: Set<string>
): {
  data: TMode extends "create" ? McpServerWriteInput : McpServerPatchInput;
  warnings: string[];
} {
  const next = cloneJson(raw);
  const referencedSecrets = new Set<string>();

  if (typeof next.url === "string" && hasEmbeddedUrlCredentials(next.url)) {
    throw new Error(
      "Do not embed credentials in `mcp.url`. Pass authentication via `headers` with `{{secret:name}}` or `auth: { type: \"oauth\" }`, or let the user finish setup in Settings -> MCP."
    );
  }

  if (next.proxy === null) {
    next.proxy = "";
  }
  if (typeof next.proxy === "string" && next.proxy.trim()) {
    if (hasEmbeddedProxyCredentials(next.proxy)) {
      throw new Error(
        "Do not pass proxy credentials in plaintext `mcp.proxy`. Pass a non-credentialed proxy URL or omit `proxy` so the user can configure it in Settings -> MCP."
      );
    }
    if (!isValidProviderProxy(next.proxy)) {
      throw new Error("Invalid `mcp.proxy` (expected \"\", \"direct\", or an http(s)/socks5(h) URL).");
    }
  }

  inspectMcpKeyValueInput(next.headers, "headers", referencedSecrets);
  inspectMcpKeyValueInput(next.env, "env", referencedSecrets);

  if (Array.isArray(next.args)) {
    const isSensitiveHeaderArg = (rawHeader: string): boolean => {
      const colon = rawHeader.indexOf(":");
      if (colon <= 0) return false;
      const headerName = rawHeader.slice(0, colon).trim();
      const headerVal = rawHeader.slice(colon + 1).trim();
      return Boolean(headerVal && isSensitiveMcpKey(headerName) && !/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(headerVal));
    };
    let prevFlag: { name: string; kind: "secret" | "header" } | null = null;
    for (const item of next.args) {
      if (typeof item !== "string") {
        prevFlag = null;
        continue;
      }
      if (prevFlag) {
        const trimmedArg = item.trim();
        if (prevFlag.kind === "secret") {
          if (trimmedArg && !/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(trimmedArg)) {
            throw new Error(
              `Do not pass plaintext secret after \`${prevFlag.name}\` in \`mcp.args\`. Pass credentials via \`env\` using \`{{secret:name}}\` or let the user configure them in Settings -> MCP.`
            );
          }
        } else if (isSensitiveHeaderArg(trimmedArg)) {
          throw new Error(
            `Do not pass plaintext secret header after \`${prevFlag.name}\` in \`mcp.args\`. Pass credentials via \`env\` using \`{{secret:name}}\` or let the user configure them in Settings -> MCP.`
          );
        }
        prevFlag = null;
        continue;
      }
      const eq = item.indexOf("=");
      if (eq > 0 && item.startsWith("-")) {
        const flag = item.slice(0, eq);
        const val = item.slice(eq + 1).trim();
        if (EXPLICIT_SECRET_ARG_FLAG_RE.test(flag)) {
          if (val && !/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(val)) {
            throw new Error(
              `Do not pass plaintext secret in \`${flag}=…\` inside \`mcp.args\`. Pass credentials via \`env\` using \`{{secret:name}}\` or let the user configure them in Settings -> MCP.`
            );
          }
          continue;
        }
        if (HEADER_ARG_FLAG_RE.test(flag) && isSensitiveHeaderArg(val)) {
          throw new Error(
            `Do not pass plaintext secret header in \`${flag}=…\` inside \`mcp.args\`. Pass credentials via \`env\` using \`{{secret:name}}\` or let the user configure them in Settings -> MCP.`
          );
        }
        if (hasEmbeddedUrlCredentials(val)) {
          throw new Error(
            "Do not pass credential-bearing URLs in `mcp.args`. Pass credentials via `env` using `{{secret:name}}` or let the user configure them in Settings -> MCP."
          );
        }
      }
      if (EXPLICIT_SECRET_ARG_FLAG_RE.test(item)) {
        prevFlag = { name: item, kind: "secret" };
        continue;
      }
      if (HEADER_ARG_FLAG_RE.test(item)) {
        prevFlag = { name: item, kind: "header" };
        continue;
      }
      const embeddedUris = item.match(EMBEDDED_URI_RE) ?? [];
      if (
        hasEmbeddedUrlCredentials(item) ||
        embeddedUris.some((uri) => hasEmbeddedUrlCredentials(uri)) ||
        redactSecrets(item) !== item
      ) {
        throw new Error(
          "Do not pass plaintext credentials in `mcp.args`. Pass credentials via `env` using `{{secret:name}}` or let the user configure them in Settings -> MCP."
        );
      }
    }
  }

  if (isRecord(next.auth) && next.auth.type === "oauth") {
    const auth = next.auth;
    const clearClientSecret = auth.clearClientSecret === true;
    delete auth.clearClientSecret;

    const hasNewClientSecret =
      typeof auth.clientSecret === "string" && auth.clientSecret.trim() !== "";
    if (clearClientSecret && hasNewClientSecret) {
      throw new Error("Do not pass both `auth.clearClientSecret: true` and `auth.clientSecret` in the same call.");
    }
    if (auth.clientSecret === null) {
      auth.clientSecret = "";
    }
    if (typeof auth.clientSecret === "string" && auth.clientSecret.trim() !== "") {
      if (!isPureSecretRefOnly(auth.clientSecret)) {
        throw new Error(
          "Do not pass plaintext `auth.clientSecret`. Save it via `secrets` (`ask`) and pass `{{secret:name}}`, or omit it so the user can enter it in Settings -> MCP."
        );
      }
      for (const ref of extractSecretRefs(auth.clientSecret)) referencedSecrets.add(ref);
    }

    if (auth.oauthClientId === null) {
      auth.oauthClientId = "";
    }
    if (auth.scopes === null) {
      delete auth.scopes;
    } else if (
      mode === "update" &&
      auth.scopes === undefined &&
      existing?.auth.type === "oauth" &&
      existing.auth.scopes &&
      existing.auth.scopes.length > 0
    ) {
      auth.scopes = [...existing.auth.scopes];
    }
    if (auth.callbackPort === null) {
      delete auth.callbackPort;
    } else if (
      mode === "update" &&
      auth.callbackPort === undefined &&
      existing?.auth.type === "oauth" &&
      existing.auth.callbackPort !== undefined
    ) {
      auth.callbackPort = existing.auth.callbackPort;
    }

    if (clearClientSecret) {
      auth.clientSecret = "";
      auth.keepExistingClientSecret = false;
    } else if (
      mode === "update" &&
      auth.clientSecret === undefined &&
      auth.keepExistingClientSecret === undefined
    ) {
      auth.keepExistingClientSecret = true;
    }
  }

  const schema = mode === "create" ? createMcpSchema.strict() : patchMcpSchema.strict();
  const parsed = schema.safeParse(next);
  if (!parsed.success) {
    throw new Error(formatMcpValidationError(parsed.error));
  }

  const warnings: string[] = [];
  if (secretStore) {
    for (const secretName of referencedSecrets) {
      const val = secretStore.readValue(secretName);
      if (val === null) {
        warnings.push(
          `Referenced secret "${secretName}" is not saved yet. Ask for it via \`secrets\` (\`ask\`) or let the user configure it in Settings -> MCP before connecting.`
        );
      } else {
        recordResolvedSecret(val, resolvedSecrets);
      }
    }
  }

  return {
    data: parsed.data as TMode extends "create" ? McpServerWriteInput : McpServerPatchInput,
    warnings
  };
}

/** Collects saved or candidate ACP environment variable values and
 *  credential-bearing CLI argument values so diagnostics/errors from ACP
 *  subprocesses (probes, listings, checks, quotas) never leak them. */
function collectAcpSecrets(acp: unknown, resolvedSecrets: Set<string>): void {
  if (!isRecord(acp)) return;
  if (isRecord(acp.env)) {
    for (const value of Object.values(acp.env)) {
      if (typeof value === "string") recordResolvedSecret(value, resolvedSecrets);
    }
  }
  if (Array.isArray(acp.args)) {
    let nextIsSecret = false;
    for (const item of acp.args) {
      if (typeof item !== "string") {
        nextIsSecret = false;
        continue;
      }
      if (nextIsSecret) {
        recordResolvedSecret(item, resolvedSecrets);
        nextIsSecret = false;
        continue;
      }
      const eq = item.indexOf("=");
      if (eq > 0 && item.startsWith("-") && SENSITIVE_CLI_FLAG_RE.test(item.slice(0, eq))) {
        recordResolvedSecret(item.slice(eq + 1), resolvedSecrets);
        continue;
      }
      if (SENSITIVE_CLI_FLAG_RE.test(item)) {
        nextIsSecret = true;
      }
    }
  }
}

/** Redacts ACP environment variable values and credential-bearing CLI arguments
 *  before returning settings payloads or diff summaries to the model. */
function redactProviderForTool(provider: ProviderSettings): ProviderSettings {
  if (!provider.acp) return provider;
  const rawEnv = provider.acp.env;
  const redactedEnv = rawEnv
    ? Object.fromEntries(
        Object.entries(rawEnv).map(([key, value]) => [key, value ? "[REDACTED]" : ""])
      )
    : undefined;
  const redactedArgs = Array.isArray(provider.acp.args)
    ? redactAcpArgs(provider.acp.args)
    : undefined;
  return {
    ...provider,
    acp: {
      ...provider.acp,
      ...(redactedArgs ? { args: redactedArgs } : {}),
      ...(redactedEnv ? { env: redactedEnv } : {})
    }
  };
}

function redactPayloadForTool(payload: SettingsConfigPayload): SettingsConfigPayload {
  const providers = Object.fromEntries(
    Object.entries(payload.models.providers).map(([id, cfg]) => [id, redactProviderForTool(cfg)])
  );
  return {
    ...payload,
    models: {
      ...payload.models,
      providers
    }
  };
}

function readSecretOrThrow(
  secretStore: Pick<SecretStore, "readValue"> | undefined,
  secretName: string,
  resolvedSecrets: Set<string>
): string {
  if (!secretStore) {
    throw new Error("Secrets storage is unavailable on this server.");
  }
  if (!isSecretName(secretName)) {
    throw new Error(`Invalid secret name "${secretName}".`);
  }
  const value = secretStore.readValue(secretName);
  if (value === null) {
    throw new Error(`Secret "${secretName}" was not found. Ask the user for it with \`secrets\` (\`ask\`) first.`);
  }
  recordResolvedSecret(value, resolvedSecrets);
  return value;
}

/** Checks that a dotted `secretRefs` path points strictly to a write-only secret
 *  destination (preventing exfiltration of secrets into readable config fields). */
function validateSecretRefPath(
  segments: string[],
  patch: Record<string, unknown>,
  current: SettingsConfigPayload
): { kind: "secret" | "proxy" } {
  if (segments.length < 2 || segments.some((s) => !s || FORBIDDEN_PATH_SEGMENTS.has(s))) {
    throw new Error(`Invalid secretRefs path "${segments.join(".")}".`);
  }
  if (segments[0] === "voice" && segments.length === 2) {
    if (segments[1] === "apiKey") return { kind: "secret" };
    if (segments[1] === "proxy") return { kind: "proxy" };
  }
  if (
    segments[0] === "voice" &&
    segments[1] === "profiles" &&
    segments.length === 4 &&
    (segments[2] === "openai" || segments[2] === "qwen")
  ) {
    if (segments[3] === "apiKey") return { kind: "secret" };
    if (segments[3] === "proxy") return { kind: "proxy" };
  }
  if (segments[0] === "webSearch" && segments[1] === "kinds" && segments.length === 4) {
    const kind = SEARCH_KINDS.find((k) => k.id === segments[2]);
    const field = kind?.fields.find((f) => f.key === segments[3]);
    if (field?.type === "secret") return { kind: "secret" };
  }
  if (
    segments[0] === "notifications" &&
    segments[1] === "upsert" &&
    segments.length === 5 &&
    /^\d+$/.test(segments[2]!) &&
    segments[3] === "values"
  ) {
    const idx = Number(segments[2]);
    const notif = isRecord(patch.notifications) ? patch.notifications : null;
    const upsert = notif && Array.isArray(notif.upsert) ? notif.upsert : null;
    const entry = upsert && isRecord(upsert[idx]) ? upsert[idx] : null;
    let kindId = typeof entry?.kind === "string" ? entry.kind : "";
    if (!kindId && typeof entry?.id === "string") {
      kindId = current.notifications.channels.find((c) => c.id === entry.id)?.kind ?? "";
    }
    const channelKind = CHANNEL_KINDS.find((k) => k.id === kindId);
    if (channelKind?.secretKeys.includes(segments[4]!)) {
      return { kind: "secret" };
    }
  }
  throw new Error(
    `secretRefs path "${segments.join(".")}" is not an allowed secret field. Only write-only secret fields (voice.apiKey, voice.proxy, webSearch secret fields, and notification channel secret values) may receive secrets; for provider credentials use \`create_provider\`/\`update_provider\` with \`apiKeySecret\`/\`proxySecret\`.`
  );
}

function setAtPath(root: Record<string, unknown>, segments: string[], value: string): void {
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const nextSeg = segments[i + 1]!;
    if (Array.isArray(cursor)) {
      const index = Number(seg);
      if (!Number.isInteger(index) || index < 0 || index >= cursor.length) {
        throw new Error(`secretRefs array index ${seg} is out of bounds in "${segments.join(".")}".`);
      }
      if (!isRecord(cursor[index])) {
        throw new Error(`secretRefs target "${segments.slice(0, i + 1).join(".")}" must be an object.`);
      }
      cursor = cursor[index];
      continue;
    }
    if (!isRecord(cursor)) {
      throw new Error(`secretRefs target "${segments.slice(0, i).join(".")}" must be an object.`);
    }
    const existing = cursor[seg];
    if (existing === undefined) {
      if (/^\d+$/.test(nextSeg)) {
        throw new Error(`secretRefs requires "${segments.slice(0, i + 1).join(".")}" to already exist in \`patch\`.`);
      }
      const fresh: Record<string, unknown> = {};
      cursor[seg] = fresh;
      cursor = fresh;
    } else {
      cursor = existing;
    }
  }
  const leaf = segments[segments.length - 1]!;
  if (!isRecord(cursor)) {
    throw new Error(`secretRefs parent "${segments.slice(0, -1).join(".")}" must be an object.`);
  }
  cursor[leaf] = value;
}

/** Rejects plaintext API keys, tokens, or credentialed proxy URLs inside `update` patch. */
function assertNoPlaintextSecretsInPatch(
  patch: Record<string, unknown>,
  before: SettingsConfigPayload
): void {
  if (isRecord(patch.voice)) {
    if (typeof patch.voice.apiKey === "string" && patch.voice.apiKey.trim()) {
      throw new Error("Do not pass plaintext `voice.apiKey`. Save it via `secrets` (`ask`) and reference it with `secretRefs: [{ path: \"voice.apiKey\", secretName: \"...\" }]`.");
    }
    if (typeof patch.voice.proxy === "string" && hasEmbeddedProxyCredentials(patch.voice.proxy)) {
      throw new Error("Do not pass proxy credentials in plaintext `voice.proxy`. Save the proxy URL via `secrets` (`ask`) and pass it with `secretRefs: [{ path: \"voice.proxy\", secretName: \"...\" }]`.");
    }
    if (isRecord(patch.voice.profiles)) {
      for (const providerKey of ["openai", "qwen"] as const) {
        const prof = patch.voice.profiles[providerKey];
        if (!isRecord(prof)) continue;
        if (typeof prof.apiKey === "string" && prof.apiKey.trim()) {
          throw new Error(`Do not pass plaintext \`voice.profiles.${providerKey}.apiKey\`. Save it via \`secrets\` (\`ask\`) and reference it with \`secretRefs: [{ path: "voice.profiles.${providerKey}.apiKey", secretName: "..." }]\`.`);
        }
        if (typeof prof.proxy === "string" && hasEmbeddedProxyCredentials(prof.proxy)) {
          throw new Error(`Do not pass proxy credentials in plaintext \`voice.profiles.${providerKey}.proxy\`. Save the proxy URL via \`secrets\` (\`ask\`) and pass it with \`secretRefs: [{ path: "voice.profiles.${providerKey}.proxy", secretName: "..." }]\`.`);
        }
      }
    }
  }
  if (isRecord(patch.models) && Object.hasOwn(patch.models, "providers")) {
    throw new Error("Do not edit `models.providers` via `update` (partial provider maps would remove omitted providers). Use `create_provider`, `update_provider`, or `delete_provider` instead.");
  }
  if (isRecord(patch.webSearch) && isRecord(patch.webSearch.kinds)) {
    for (const [kindId, rawValues] of Object.entries(patch.webSearch.kinds)) {
      if (!isRecord(rawValues)) continue;
      const kind = SEARCH_KINDS.find((k) => k.id === kindId);
      if (!kind) continue;
      for (const field of kind.fields) {
        if (field.type !== "secret") continue;
        const val = rawValues[field.key];
        if (typeof val === "string" && val.trim()) {
          throw new Error(`Do not pass plaintext \`webSearch.kinds.${kindId}.${field.key}\`. Save it via \`secrets\` (\`ask\`) and pass it with \`secretRefs\`.`);
        }
      }
    }
  }
  if (isRecord(patch.notifications) && Array.isArray(patch.notifications.upsert)) {
    for (let i = 0; i < patch.notifications.upsert.length; i++) {
      const entry = patch.notifications.upsert[i];
      if (!isRecord(entry) || !isRecord(entry.values)) continue;
      let kindId = typeof entry.kind === "string" ? entry.kind : "";
      if (!kindId && typeof entry.id === "string") {
        kindId = before.notifications.channels.find((c) => c.id === entry.id)?.kind ?? "";
      }
      const kind = CHANNEL_KINDS.find((k) => k.id === kindId);
      if (!kind) continue;
      for (const secretKey of kind.secretKeys) {
        const val = entry.values[secretKey];
        if (typeof val === "string" && val.trim()) {
          throw new Error(`Do not pass plaintext \`notifications.upsert.${i}.values.${secretKey}\`. Save it via \`secrets\` (\`ask\`) and pass it with \`secretRefs\`.`);
        }
      }
    }
  }
}

/** Resolves `apiKeySecret` / `proxySecret` on a provider payload and rejects plaintext secrets. */
function resolveProviderPayloadSecrets(
  raw: Record<string, unknown>,
  secretStore: Pick<SecretStore, "readValue"> | undefined,
  resolvedSecrets: Set<string>
): Record<string, unknown> {
  if (typeof raw.apiKey === "string" && raw.apiKey.trim()) {
    throw new Error("Do not pass plaintext `apiKey`. Save it via `secrets` (`ask`) and pass `apiKeySecret: \"<secretName>\"` instead.");
  }
  if (typeof raw.proxy === "string" && hasEmbeddedProxyCredentials(raw.proxy)) {
    throw new Error("Do not pass proxy credentials in plaintext `proxy`. Save the proxy URL via `secrets` (`ask`) and pass `proxySecret: \"<secretName>\"` instead.");
  }
  const next = cloneJson(raw);
  const hasReplacementSecret =
    Object.hasOwn(next, "apiKeySecret") &&
    next.apiKeySecret !== undefined &&
    next.apiKeySecret !== null &&
    next.apiKeySecret !== "";
  if (next.clearApiKey === true && hasReplacementSecret) {
    throw new Error("Do not pass both `clearApiKey: true` and `apiKeySecret` in the same call.");
  }
  if (Object.hasOwn(next, "apiKeySecret")) {
    const secretName = next.apiKeySecret;
    delete next.apiKeySecret;
    if (secretName !== undefined && secretName !== null && secretName !== "") {
      if (typeof secretName !== "string") throw new Error("apiKeySecret must be a secret name string.");
      next.apiKey = readSecretOrThrow(secretStore, secretName.trim(), resolvedSecrets);
    }
  }
  if (Object.hasOwn(next, "proxySecret")) {
    const secretName = next.proxySecret;
    delete next.proxySecret;
    if (secretName !== undefined && secretName !== null && secretName !== "") {
      if (typeof secretName !== "string") throw new Error("proxySecret must be a secret name string.");
      const proxyValue = readSecretOrThrow(secretStore, secretName.trim(), resolvedSecrets);
      if (!isValidProviderProxy(proxyValue)) {
        throw new Error(`Secret "${secretName}" is not a valid proxy URL (expected "direct" or an http(s)/socks5(h) URL).`);
      }
      next.proxy = proxyValue;
    }
  }
  return next;
}

/** Validates the effective resulting personal agent primary model produced by
 *  a config patch, ensuring the personal agent cannot clear its own model or
 *  switch onto an unrunnable provider/model (including missing baseURL on custom
 *  Messages/OpenAI-compatible providers). */
function validatePersonalSelfModel(
  before: SettingsConfigPayload,
  preview: ReturnType<SettingsService["previewUpdateConfig"]>
): void {
  const beforeRef = before.agent.personalModel.model?.trim() || "";
  const afterRef = preview.payload.agent.personalModel.model?.trim() || "";
  if (afterRef === beforeRef) return;

  if (!afterRef) {
    throw new Error(
      `Refused clearing the personal agent's active model ("${beforeRef}"). Switch \`agent.personalModel\` or \`models.default.model\` to another configured model instead.`
    );
  }
  const problem = preview.checkModelReady(afterRef);
  if (problem) {
    throw new Error(`Refused switching personal agent to "${afterRef}": ${problem}`);
  }
}

/** Prevents `update_provider` from breaking any provider currently serving the
 *  personal agent's route or the invoking personal thread's composer override —
 *  checking explicit key clears, clearing previously configured models (including
 *  emptying the model list), and post-update resolved model readiness (auth,
 *  required baseURL, and non-decision kind). */
function validatePersonalProviderUpdate(
  providerId: string,
  resolvedPatch: Record<string, unknown>,
  before: SettingsConfigPayload,
  preview: ReturnType<SettingsService["previewUpdateProvider"]>,
  protectedRefs: ReadonlySet<string>
): void {
  const beforeProvider = before.models.providers[providerId];
  const providerName = beforeProvider?.name ?? providerId;
  const matchingRefs: Array<{ ref: string; modelId: string }> = [];
  for (const ref of protectedRefs) {
    const trimmed = ref.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash >= trimmed.length - 1) continue;
    if (trimmed.slice(0, slash) === providerId) {
      matchingRefs.push({ ref: trimmed, modelId: trimmed.slice(slash + 1) });
    }
  }
  if (matchingRefs.length === 0) return;

  const patchKeys = Object.keys(resolvedPatch).filter((k) => resolvedPatch[k] !== undefined);
  // Display-name-only renames preserve ID, routing, and credentials without
  // affecting model execution (matching SettingsService's rename-only fast path).
  if (patchKeys.length === 1 && patchKeys[0] === "name") return;

  const clearsKey = resolvedPatch.clearApiKey === true || resolvedPatch.apiKey === null;
  if (clearsKey) {
    throw new Error(
      `Refused clearing the API key on "${providerName}" (${providerId}) because it currently serves the personal agent's active model (${matchingRefs[0]!.ref}). Switch the active model first.`
    );
  }
  const touchesModels =
    Object.hasOwn(resolvedPatch, "models") ||
    (Object.hasOwn(resolvedPatch, "upsertModels") && resolvedPatch.upsertModels !== undefined) ||
    (Object.hasOwn(resolvedPatch, "removeModels") && resolvedPatch.removeModels !== undefined);
  const hadModels = (beforeProvider?.models.length ?? 0) > 0;
  for (const { ref } of matchingRefs) {
    const problem = preview.checkModelReady(ref, {
      requireListed: touchesModels && hadModels,
      checkListed: touchesModels
    });
    if (problem) {
      throw new Error(
        `Refused updating "${providerName}" (${providerId}) while serving the personal agent's active model (${ref}): ${problem} Switch the active model first.`
      );
    }
  }
}

/** Identifies high-risk changes inside `update` from the dry-run resulting config,
 *  catching direct disables, null resets, and indirect disabling (e.g. removing
 *  the last Judgement LLM while tool review is enabled). */
function highRiskUpdateReasons(
  before: SettingsConfigPayload,
  preview: ReturnType<SettingsService["previewUpdateConfig"]>,
  patch: Record<string, unknown>
): string[] {
  const reasons: string[] = [];
  if (preview.persistedHost !== preview.beforePersistedHost) {
    reasons.push(`Changing server.host (${preview.beforePersistedHost} -> ${preview.persistedHost}) changes network binding and requires a server restart.`);
  }
  if (preview.persistedPort !== preview.beforePersistedPort) {
    reasons.push(`Changing server.port (${preview.beforePersistedPort} -> ${preview.persistedPort}) changes the listen port and requires a server restart.`);
  }
  if (before.agent.toolReviewEnabled && !preview.payload.agent.toolReviewEnabled) {
    const explicitDisable =
      isRecord(patch.agent) &&
      Object.hasOwn(patch.agent, "toolReviewEnabled") &&
      patch.agent.toolReviewEnabled !== undefined &&
      patch.agent.toolReviewEnabled !== true;
    reasons.push(
      explicitDisable
        ? "Disabling agent.toolReviewEnabled turns off automatic high-risk tool-call review."
        : "This routing change removes the last Judgement LLM and automatically disables agent.toolReviewEnabled."
    );
  }
  if (preview.payload.agent.toolReviewRules.trim() !== before.agent.toolReviewRules.trim()) {
    reasons.push("Modifying agent.toolReviewRules changes the safety review rules for agents.");
  }
  return reasons;
}

function summarizeValue(value: unknown): string {
  if (value === null || value === undefined) return "unset";
  if (typeof value === "string") return value || "\"\"";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((item) => isRecord(item) && typeof item.model === "string")) {
      return `[${value.map((item) => String((item as Record<string, unknown>).model)).join(", ")}]`;
    }
    if (value.every((item) => typeof item === "string")) {
      return `[${value.join(", ")}]`;
    }
    return `[${value.length} items]`;
  }
  if (isRecord(value) && typeof value.model === "string") {
    const effort = typeof value.reasoningEffort === "string" && value.reasoningEffort !== "provider-default"
      ? ` (${value.reasoningEffort})`
      : "";
    return `${value.model}${effort}`;
  }
  return JSON.stringify(value);
}

function summarizeModelEntry(model: ProviderSettings["models"][number]): string {
  const parts: string[] = [`input=${summarizeValue(model.input)}`];
  if (model.enabled === false) parts.push("enabled=false");
  if (typeof model.supportsReasoning === "boolean") parts.push(`supportsReasoning=${model.supportsReasoning}`);
  if (model.protocol) parts.push(`protocol=${model.protocol}`);
  if (model.kind) parts.push(`kind=${model.kind}`);
  if (typeof model.contextWindowTokens === "number") parts.push(`contextWindowTokens=${model.contextWindowTokens}`);
  if (typeof model.quotaPauseBelowPercent === "number") parts.push(`quotaPauseBelowPercent=${model.quotaPauseBelowPercent}`);
  if (model.price) parts.push(`price=${summarizeValue(model.price)}`);
  return parts.join(", ");
}

function collectProviderModelsDiff(
  beforeModels: readonly ProviderSettings["models"][number][],
  afterModels: readonly ProviderSettings["models"][number][],
  prefix: string,
  out: string[]
): void {
  const beforeById = new Map(beforeModels.map((model) => [model.id, model]));
  const afterById = new Map(afterModels.map((model) => [model.id, model]));
  const startLen = out.length;

  for (const prev of beforeModels) {
    if (!afterById.has(prev.id)) {
      out.push(`${prefix}[-${prev.id}]: removed`);
    }
  }
  for (const next of afterModels) {
    const prev = beforeById.get(next.id);
    if (!prev) {
      out.push(`${prefix}[+${next.id}]: ${summarizeModelEntry(next)}`);
    } else if (JSON.stringify(prev) !== JSON.stringify(next)) {
      collectDiffs(prev, next, `${prefix}[${next.id}]`, out);
    }
  }
  if (out.length === startLen) {
    const beforeOrder = beforeModels.map((model) => model.id);
    const afterOrder = afterModels.map((model) => model.id);
    if (beforeOrder.length !== afterOrder.length || beforeOrder.some((id, idx) => id !== afterOrder[idx])) {
      out.push(`${prefix}: reordered [${afterOrder.join(", ")}]`);
    }
  }
}

function collectProviderDiffs(
  beforeProvider: ProviderSettings | undefined,
  afterProvider: ProviderSettings,
  prefix: string,
  out: string[]
): void {
  if (!beforeProvider) {
    collectDiffs(beforeProvider, afterProvider, prefix, out);
    return;
  }
  const beforeRec = beforeProvider as unknown as Record<string, unknown>;
  const afterRec = afterProvider as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(beforeRec), ...Object.keys(afterRec)]);
  for (const key of keys) {
    if (key === "models") {
      collectProviderModelsDiff(beforeProvider.models, afterProvider.models, `${prefix}.models`, out);
      continue;
    }
    collectDiffs(beforeRec[key], afterRec[key], `${prefix}.${key}`, out);
  }
}

/** Warns when a chat model is newly added or updated with image input disabled,
 *  so agents and users immediately notice accidental `input: ["text"]` writes. */
function collectTextOnlyChatModelWarnings(
  afterModels: readonly ProviderSettings["models"][number][],
  beforeModels?: readonly ProviderSettings["models"][number][]
): string[] {
  const beforeById = beforeModels ? new Map(beforeModels.map((model) => [model.id, model])) : null;
  const warnings: string[] = [];
  for (const model of afterModels) {
    if (model.kind) continue;
    if (model.input.includes("image")) continue;
    if (!beforeById) {
      warnings.push(
        `Model "${model.id}" has image input disabled (input: ["text"]). Omit \`input\` or include "image" unless this model is strictly text-only.`
      );
      continue;
    }
    const prev = beforeById.get(model.id);
    if (!prev) {
      warnings.push(
        `Model "${model.id}" was added with image input disabled (input: ["text"]). Omit \`input\` or include "image" unless this model is strictly text-only.`
      );
      continue;
    }
    if (prev.kind || prev.input.includes("image")) {
      warnings.push(
        `Model "${model.id}" now has image input disabled (input: ["text"]). Include "image" (or pass input: null) unless you intentionally disabled image input.`
      );
    }
  }
  return warnings;
}

function collectDiffs(before: unknown, after: unknown, prefix: string, out: string[]): void {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  if (isRecord(before) && isRecord(after) && !("model" in before && "reasoningEffort" in before)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      if (key === "modelOverrides" || key === "restartRequired" || key === "updatedAt" || key === "lastCheckedAt") continue;
      collectDiffs(before[key], after[key], prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }
  out.push(`${prefix}: ${summarizeValue(before)} -> ${summarizeValue(after)}`);
}

function normalizePinnedModelRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PINNED_REF_LENGTH) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  return trimmed;
}

function selectSection(
  payload: SettingsConfigPayload,
  pinnedModels: string[],
  mcpServers: McpServerDto[] | undefined,
  section: SettingsToolSection
): unknown {
  if (section === "all") {
    return {
      ...payload,
      pinnedModels,
      ...(mcpServers !== undefined ? { mcp: { servers: mcpServers } } : {})
    };
  }
  if (section === "pinnedModels") {
    return { pinnedModels };
  }
  if (section === "mcp") {
    return { mcp: { servers: mcpServers ?? [] } };
  }
  return { [section]: payload[section], restartRequired: payload.restartRequired };
}

/** Builds the personal-agent `settings` tool backed directly by `SettingsService`
 *  and `SecretStore`. Registered strictly in the `personal` scope. */
export function buildSettingsTool(deps: SettingsToolDeps): ToolDefinition<SettingsToolInput, unknown> {
  const { settingsService, appSettingsStore, secretStore, mcpService, getThreadModelRefs, sse } = deps;

  return {
    name: SETTINGS_TOOL,
    description: SETTINGS_TOOL_DESCRIPTION,
    parameters: settingsToolParams,
    handler: async (input, ctx) => {
      const resolvedSecrets = new Set<string>();
      try {
        switch (input.action) {
          case "get": {
            const section = input.section ?? "all";
            if (section === "mcp" && !mcpService) {
              return { error: "MCP server management is unavailable on this server." };
            }
            const payload = redactPayloadForTool(settingsService.getConfigPayload(false));
            const pinnedModels = appSettingsStore?.getPinnedModels() ?? [];
            const mcpServers = mcpService
              ? mcpService.list().map((server) => redactMcpServerForTool(server, resolvedSecrets))
              : undefined;
            return selectSection(payload, pinnedModels, mcpServers, section);
          }

          case "update": {
            const before = settingsService.getConfigPayload(false);
            const rawPatch = input.patch ? cloneJson(input.patch as Record<string, unknown>) : {};
            assertNoPlaintextSecretsInPatch(rawPatch, before);

            if (input.secretRefs && input.secretRefs.length > 0) {
              for (const ref of input.secretRefs) {
                const segments = ref.path.split(".");
                const target = validateSecretRefPath(segments, rawPatch, before);
                const secretValue = readSecretOrThrow(secretStore, ref.secretName, resolvedSecrets);
                if (target.kind === "proxy" && !isValidProviderProxy(secretValue)) {
                  throw new Error(`Secret "${ref.secretName}" is not a valid proxy URL (expected "direct" or an http(s)/socks5(h) URL).`);
                }
                setAtPath(rawPatch, segments, secretValue);
              }
            }

            const preview = settingsService.previewUpdateConfig(rawPatch);
            validatePersonalSelfModel(before, preview);

            const highRisk = highRiskUpdateReasons(before, preview, rawPatch);
            if (highRisk.length > 0 && input.confirmedByUser !== true) {
              return {
                needsConfirmation: true,
                reasons: highRisk,
                message: "This change requires explicit user confirmation. Ask the user or retry with `confirmedByUser: true` only if they already requested it."
              };
            }

            const after = settingsService.updateConfig(rawPatch);
            const safeBefore = redactPayloadForTool(before);
            const safeAfter = redactPayloadForTool(after);
            const changes: string[] = [];
            collectDiffs(safeBefore, safeAfter, "", changes);
            const touchedSections = Object.keys(rawPatch).filter(
              (key): key is keyof SettingsConfigPayload => key in safeAfter
            );
            const updated: Record<string, unknown> = {};
            for (const sec of touchedSections) updated[sec] = safeAfter[sec];
            return {
              ok: true,
              changes,
              restartRequired: safeAfter.restartRequired,
              updated
            };
          }

          case "create_provider": {
            const rawProvider = input.provider as Record<string, unknown>;
            if (
              (Object.hasOwn(rawProvider, "upsertModels") && rawProvider.upsertModels !== undefined) ||
              (Object.hasOwn(rawProvider, "removeModels") && rawProvider.removeModels !== undefined)
            ) {
              throw new Error("Use `models` when creating a provider; `upsertModels` and `removeModels` are only for `update_provider`.");
            }
            const resolved = resolveProviderPayloadSecrets(
              rawProvider,
              secretStore,
              resolvedSecrets
            );
            const created = settingsService.createProvider(resolved);
            const warnings = collectTextOnlyChatModelWarnings(created.provider.models);
            return {
              ok: true,
              providerId: created.id,
              provider: redactProviderForTool(created.provider),
              defaultModel: created.config.models.default.model,
              ...(warnings.length > 0 ? { warnings } : {})
            };
          }

          case "update_provider": {
            const before = settingsService.getConfigPayload(false);
            const match = resolveProviderId(input.providerId!, before.models.providers);
            if (!match.ok) return { error: match.error };

            const beforeProvider = before.models.providers[match.id];
            const resolved = resolveProviderPayloadSecrets(
              input.provider as Record<string, unknown>,
              secretStore,
              resolvedSecrets
            );
            const preview = settingsService.previewUpdateProvider(match.id, resolved);
            const protectedRefs = new Set<string>();
            const routeRef = before.agent.personalModel.model?.trim();
            if (routeRef) protectedRefs.add(routeRef);
            if (ctx?.threadId && getThreadModelRefs) {
              for (const ref of getThreadModelRefs(ctx.threadId)) {
                const trimmed = ref.trim();
                if (trimmed) protectedRefs.add(trimmed);
              }
            }
            validatePersonalProviderUpdate(match.id, resolved, before, preview, protectedRefs);
            if (before.agent.toolReviewEnabled && preview.disablesToolReview && input.confirmedByUser !== true) {
              return {
                needsConfirmation: true,
                reasons: ["This provider update removes the last Judgement LLM and automatically disables agent.toolReviewEnabled."],
                message: "This change requires explicit user confirmation. Ask the user or retry with `confirmedByUser: true` only if they already requested it."
              };
            }
            const updated = settingsService.updateProvider(match.id, resolved);
            const safeBeforeProvider = beforeProvider ? redactProviderForTool(beforeProvider) : undefined;
            const safeAfterProvider = redactProviderForTool(updated.provider);
            const changes: string[] = [];
            collectProviderDiffs(safeBeforeProvider, safeAfterProvider, `provider.${match.id}`, changes);
            const touchedModels =
              Object.hasOwn(resolved, "models") ||
              (Object.hasOwn(resolved, "upsertModels") && resolved.upsertModels !== undefined) ||
              (Object.hasOwn(resolved, "removeModels") && resolved.removeModels !== undefined);
            const warnings = touchedModels
              ? collectTextOnlyChatModelWarnings(updated.provider.models, beforeProvider?.models ?? [])
              : [];
            return {
              ok: true,
              providerId: updated.id,
              provider: safeAfterProvider,
              changes,
              ...(warnings.length > 0 ? { warnings } : {})
            };
          }

          case "delete_provider": {
            const before = settingsService.getConfigPayload(false);
            const match = resolveProviderId(input.providerId!, before.models.providers);
            if (!match.ok) return { error: match.error };
            const target = before.models.providers[match.id]!;
            if (input.confirmedByUser !== true) {
              return {
                needsConfirmation: true,
                providerId: match.id,
                providerName: target.name,
                reasons: [`Deleting provider "${target.name}" (${match.id}) removes its saved credentials, models, and auth state and cannot be undone.`],
                message: "Confirm with the user before deleting this provider, then retry with `confirmedByUser: true`."
              };
            }
            const deleted = settingsService.deleteProvider(match.id);
            return {
              ok: true,
              deletedProviderId: deleted.id,
              deletedProviderName: target.name
            };
          }

          case "list_models": {
            const current = settingsService.getConfigPayload(false);
            const match = resolveProviderId(input.providerId!, current.models.providers);
            if (!match.ok) return { error: match.error };
            collectAcpSecrets(current.models.providers[match.id]?.acp, resolvedSecrets);
            const result = await settingsService.listProviderModels(match.id, { refresh: Boolean(input.refresh) });
            return { ok: true, providerId: match.id, ...sanitizeModelsResult(result, resolvedSecrets) };
          }

          case "probe_models": {
            const current = settingsService.getConfigPayload(false);
            const raw = cloneJson(input.provider as Record<string, unknown>);
            const candidateId =
              typeof raw.providerId === "string" ? raw.providerId
                : (!raw.providerName && input.providerId ? input.providerId : null);
            if (candidateId && !raw.providerName) {
              const match = resolveProviderId(candidateId, current.models.providers);
              if (!match.ok) return { error: match.error };
              raw.providerName = match.id;
              delete raw.providerId;
            } else if (typeof raw.providerName === "string") {
              const match = resolveProviderId(raw.providerName, current.models.providers);
              if (match.ok) raw.providerName = match.id;
            }
            if (typeof raw.providerName === "string") {
              collectAcpSecrets(current.models.providers[raw.providerName]?.acp, resolvedSecrets);
            }
            collectAcpSecrets(raw.acp, resolvedSecrets);
            const resolved = resolveProviderPayloadSecrets(raw, secretStore, resolvedSecrets);
            const result = await settingsService.probeProviderModels(resolved);
            return { ok: true, ...sanitizeModelsResult(result, resolvedSecrets) };
          }

          case "check_provider": {
            const current = settingsService.getConfigPayload(false);
            const match = resolveProviderId(input.providerId!, current.models.providers);
            if (!match.ok) return { error: match.error };
            collectAcpSecrets(current.models.providers[match.id]?.acp, resolvedSecrets);
            const result = await settingsService.checkProvider(match.id);
            return { ok: true, providerId: match.id, ...sanitizeCheckResult(result, resolvedSecrets) };
          }

          case "set_pinned_models": {
            if (!appSettingsStore) {
              return { error: "Pinned models storage is unavailable." };
            }
            if (input.pinned != null) {
              const refs: string[] = [];
              for (const item of input.pinned) {
                const ref = normalizePinnedModelRef(item);
                if (!ref) return { error: `Invalid model ref "${item}": expected "providerId/modelId".` };
                refs.push(ref);
              }
              const result = appSettingsStore.setPinnedModels(refs);
              if (result.changed) sse?.emit(SSE_EVENTS.pinnedModelsChanged, { pinned: result.pinned });
              return { ok: true, changed: result.changed, pinned: result.pinned };
            }
            const ref = normalizePinnedModelRef(input.modelRef);
            if (!ref) return { error: `Invalid modelRef "${String(input.modelRef)}": expected "providerId/modelId".` };
            const result = appSettingsStore.setPinnedModel(ref, Boolean(input.pin));
            if (result.changed) sse?.emit(SSE_EVENTS.pinnedModelsChanged, { pinned: result.pinned });
            return { ok: true, changed: result.changed, pinned: result.pinned };
          }

          case "quotas": {
            const current = settingsService.getConfigPayload(false);
            let providerName: string | undefined;
            if (input.providerId) {
              const match = resolveProviderId(input.providerId, current.models.providers);
              if (!match.ok) return { error: match.error };
              providerName = match.id;
              collectAcpSecrets(current.models.providers[match.id]?.acp, resolvedSecrets);
            } else {
              for (const cfg of Object.values(current.models.providers)) {
                collectAcpSecrets(cfg.acp, resolvedSecrets);
              }
            }
            const result = await settingsService.listAcpQuotas({
              ...(providerName ? { providerName } : {}),
              refresh: Boolean(input.refresh)
            });
            return {
              ok: true,
              providers: result.providers.map((entry) => sanitizeQuotaEntry(entry, resolvedSecrets))
            };
          }

          case "create_mcp": {
            if (!mcpService) {
              return { error: "MCP server management is unavailable on this server." };
            }
            const prepared = prepareMcpPayload(
              "create",
              input.mcp as Record<string, unknown>,
              undefined,
              secretStore,
              resolvedSecrets
            );
            const created = mcpService.create(prepared.data);
            sse?.emit(SSE_EVENTS.mcpServersChanged, { reason: "created", serverId: created.id });
            return {
              ok: true,
              mcpId: created.id,
              server: redactMcpServerForTool(created, resolvedSecrets),
              ...(prepared.warnings.length > 0 ? { warnings: prepared.warnings } : {})
            };
          }

          case "update_mcp": {
            if (!mcpService) {
              return { error: "MCP server management is unavailable on this server." };
            }
            const match = resolveMcpServer(input.mcpId!, mcpService.list());
            if (!match.ok) return { error: match.error };
            const prepared = prepareMcpPayload(
              "update",
              input.mcp as Record<string, unknown>,
              match.server,
              secretStore,
              resolvedSecrets
            );
            const updated = await mcpService.update(match.server.id, prepared.data);
            sse?.emit(SSE_EVENTS.mcpServersChanged, { reason: "updated", serverId: updated.id });
            const safeBefore = redactMcpServerForTool(match.server, resolvedSecrets);
            const safeAfter = redactMcpServerForTool(updated, resolvedSecrets);
            const changes: string[] = [];
            collectDiffs(safeBefore, safeAfter, `mcp.${match.server.id}`, changes);
            return {
              ok: true,
              mcpId: updated.id,
              server: safeAfter,
              changes,
              ...(prepared.warnings.length > 0 ? { warnings: prepared.warnings } : {})
            };
          }

          case "delete_mcp": {
            if (!mcpService) {
              return { error: "MCP server management is unavailable on this server." };
            }
            const match = resolveMcpServer(input.mcpId!, mcpService.list());
            if (!match.ok) return { error: match.error };
            if (input.confirmedByUser !== true) {
              return {
                needsConfirmation: true,
                mcpId: match.server.id,
                mcpName: match.server.name,
                reasons: [
                  `Deleting MCP server "${match.server.name}" (${match.server.id}) removes its saved configuration, cached tools, and OAuth tokens and cannot be undone.`
                ],
                message: "Confirm with the user before deleting this MCP server, then retry with `confirmedByUser: true`."
              };
            }
            await mcpService.remove(match.server.id);
            sse?.emit(SSE_EVENTS.mcpServersChanged, { reason: "deleted", serverId: match.server.id });
            return {
              ok: true,
              deletedMcpId: match.server.id,
              deletedMcpName: match.server.name
            };
          }

          case "check_mcp": {
            if (!mcpService) {
              return { error: "MCP server management is unavailable on this server." };
            }
            const match = resolveMcpServer(input.mcpId!, mcpService.list());
            if (!match.ok) return { error: match.error };
            const result = await mcpService.test(match.server.id, { signal: ctx?.signal });
            sse?.emit(SSE_EVENTS.mcpServersChanged, { reason: "checked", serverId: match.server.id });
            collectMcpServerSecrets(result.server, resolvedSecrets);
            return {
              ok: result.ok,
              mcpId: match.server.id,
              server: redactMcpServerForTool(result.server, resolvedSecrets),
              toolCount: result.toolCount,
              latencyMs: result.latencyMs,
              ...(result.error ? { error: sanitizeTextPreservingSecretRefs(result.error, resolvedSecrets) } : {})
            };
          }
        }
      } catch (err) {
        if (err instanceof ProviderInUseError) {
          return {
            error: sanitizeTextPreservingSecretRefs(err.message, resolvedSecrets),
            references: err.references
          };
        }
        return { error: sanitizeTextPreservingSecretRefs(errorText(err), resolvedSecrets) };
      }
    }
  };
}
