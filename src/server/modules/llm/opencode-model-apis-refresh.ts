import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isOpenCodeProviderType, normalizeProviderProxy } from "../../../shared/settings.js";
import type { ProviderConfig } from "../../config.js";
import {
  opencodeModelApisSnapshot,
  replaceOpenCodeModelApis,
  restoreOpenCodeModelApis,
  type OpenCodeWireApi
} from "../../config/opencode-model-apis.js";
import { createProxyHttpClient } from "../../platform/http/proxy-fetch.js";
import { resolveBunProxyOption } from "../../platform/http/proxy-bridge.js";
import type { HttpClient } from "../../platform/http/http-client.js";
import { logError } from "../../platform/logger.js";
import { opencodeRootBaseUrl } from "../opencode/opencode-api.js";
import { fetchProviderModels } from "../settings/provider-models.js";

const FILE = "opencode-model-apis.json";
const REFRESH_EVERY_MS = 24 * 60 * 60_000;

function connectionFingerprint(provider: ProviderConfig): string {
  if (!isOpenCodeProviderType(provider.type)) return "";
  const keyHash = provider.apiKey
    ? createHash("sha256").update(provider.apiKey).digest("hex").slice(0, 16)
    : "";
  const proxy = normalizeProviderProxy(provider.proxy);
  const proxyHash = proxy ? createHash("sha256").update(proxy).digest("hex").slice(0, 16) : "";
  return [
    provider.type,
    opencodeRootBaseUrl(provider.baseURL, provider.type),
    keyHash,
    provider.organizationId?.trim() ?? "",
    proxyHash
  ].join("\0");
}

export interface OpenCodeModelApisRefresher {
  /** Restores saved tags whose connection fingerprint still matches; calls
   *  onChange when memory changed. */
  load(): Promise<void>;
  /** Reads every OpenCode connection's /v1/models now; invalidates mappings
   *  for removed or changed connections, saves and calls onChange when a wire
   *  API changed. Unchanged connections whose listing fails keep their last tags. */
  refresh(): Promise<void>;
  /** A listing read elsewhere (Settings): taken as a refresh of that connection.
   *  Pass `provider` when accepting a newly saved provider before runtime config reloads. */
  accept(connection: string, apis: ReadonlyMap<string, OpenCodeWireApi>, provider?: ProviderConfig): void;
  /** Refreshes now and once a day after. */
  start(): void;
  dispose(): void;
}

/**
 * Keeps OpenCode's per-model wire API tags (`config/opencode-model-apis.ts`)
 * current: loads the saved copy at startup (only for connections whose URL,
 * key, organization, and proxy fingerprint still match), then refreshes each
 * `opencode-go` and `opencode` connection's `/v1/models` at startup and once a day.
 */
export function createOpenCodeModelApisRefresher(deps: {
  dataDir: string;
  http: HttpClient;
  providers: () => Record<string, ProviderConfig>;
  onChange: () => void;
}): OpenCodeModelApisRefresher {
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  const revisionByConnection = new Map<string, number>();
  const fingerprintByConnection = new Map<string, string>();
  const path = join(deps.dataDir, FILE);

  const save = () => {
    try {
      mkdirSync(deps.dataDir, { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          savedAt: new Date().toISOString(),
          apis: opencodeModelApisSnapshot(),
          fingerprints: Object.fromEntries(fingerprintByConnection)
        })
      );
      renameSync(tmp, path);
    } catch (e) {
      logError("opencode-model-apis", e, "the OpenCode model tags could not be saved");
    }
  };

  const listing = async (
    connection: string,
    provider: ProviderConfig
  ): Promise<ReadonlyMap<string, OpenCodeWireApi> | null> =>
    (await fetchProviderModels(provider, {
      httpClient: createProxyHttpClient(resolveBunProxyOption(provider.proxy), deps.http),
      providerName: connection
    })).opencodeApis ?? null;

  const changed = () => {
    try {
      deps.onChange();
    } catch (e) {
      logError("opencode-model-apis", e, "the config reload after an OpenCode tag change failed");
    }
  };

  const pruneStaleConnections = (): boolean => {
    const currentProviders = deps.providers();
    let pruned = false;
    for (const [connection, savedFp] of [...fingerprintByConnection.entries()]) {
      const current = currentProviders[connection];
      const currentFp = current ? connectionFingerprint(current) : "";
      if (!currentFp || currentFp !== savedFp) {
        fingerprintByConnection.delete(connection);
        revisionByConnection.set(connection, (revisionByConnection.get(connection) ?? 0) + 1);
        if (replaceOpenCodeModelApis(connection, new Map())) pruned = true;
      }
    }
    return pruned;
  };

  return {
    async load() {
      let saved: unknown;
      try {
        saved = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        return;
      }
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
      const rawApis = (saved as { apis?: unknown }).apis;
      const rawFingerprints = (saved as { fingerprints?: unknown }).fingerprints;
      if (!rawApis || typeof rawApis !== "object" || Array.isArray(rawApis)) return;
      if (!rawFingerprints || typeof rawFingerprints !== "object" || Array.isArray(rawFingerprints)) return;

      const currentProviders = deps.providers();
      const validApis: Record<string, unknown> = {};
      for (const [connection, models] of Object.entries(rawApis as Record<string, unknown>)) {
        const savedFp = (rawFingerprints as Record<string, unknown>)[connection];
        if (typeof savedFp !== "string" || !savedFp) continue;
        const current = currentProviders[connection];
        const currentFp = current ? connectionFingerprint(current) : "";
        if (!currentFp || currentFp !== savedFp) continue;
        validApis[connection] = models;
        fingerprintByConnection.set(connection, currentFp);
      }
      if (restoreOpenCodeModelApis(validApis)) changed();
    },
    async refresh() {
      let anyChanged = pruneStaleConnections();
      for (const [connection, provider] of Object.entries(deps.providers())) {
        if (disposed) return;
        if (!isOpenCodeProviderType(provider.type) || !provider.apiKey || !provider.baseURL) continue;
        const fp = connectionFingerprint(provider);
        const rev = revisionByConnection.get(connection) ?? 0;
        const apis = await listing(connection, provider);
        if (disposed || !apis) continue;
        const current = deps.providers()[connection];
        if (!current || connectionFingerprint(current) !== fp) continue;
        if ((revisionByConnection.get(connection) ?? 0) !== rev) continue;
        revisionByConnection.set(connection, rev + 1);
        fingerprintByConnection.set(connection, fp);
        if (replaceOpenCodeModelApis(connection, apis)) anyChanged = true;
      }
      if (!anyChanged) return;
      save();
      changed();
    },
    accept(connection, apis, provider) {
      revisionByConnection.set(connection, (revisionByConnection.get(connection) ?? 0) + 1);
      const current = provider ?? deps.providers()[connection];
      const currentFp = current ? connectionFingerprint(current) : "";
      const prevFp = fingerprintByConnection.get(connection) ?? "";
      let fpChanged = false;
      if (apis.size === 0 || !currentFp) {
        fpChanged = fingerprintByConnection.delete(connection);
      } else {
        fpChanged = prevFp !== currentFp;
        fingerprintByConnection.set(connection, currentFp);
      }
      const apisChanged = replaceOpenCodeModelApis(connection, apis);
      if (!apisChanged && !fpChanged) return;
      save();
      if (apisChanged) changed();
    },
    start() {
      if (timer || disposed) return;
      void this.refresh();
      timer = setInterval(() => { void this.refresh(); }, REFRESH_EVERY_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    dispose() {
      disposed = true;
      if (timer) clearInterval(timer);
      timer = null;
    }
  };
}
