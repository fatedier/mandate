import type { Context, Hono } from "hono";
import type { KiloApi } from "../../config/kilo-model-apis.js";
import type { OpenCodeWireApi } from "../../config/opencode-model-apis.js";
import type { Database } from "bun:sqlite";
import {
  API_ROUTES,
  SSE_EVENTS,
  type AcpQuotasResponseEnvelope,
  type DecisionScreenCalibrationResponseEnvelope,
  type DeleteProviderResponseEnvelope,
  type PinnedModelsResponseEnvelope,
  type ProviderModelsResponseEnvelope,
  type ProviderMutationResponseEnvelope,
  type ReorderProvidersResponseEnvelope,
  type SettingsConfigResponseEnvelope,
  type StorageCleanupResponse,
  type StorageStatusResponse
} from "../../../shared/api-contracts.js";
import { DECISION_SCREEN_TASK_VALUES, type DecisionScreenTask } from "../../../shared/settings.js";
import { DecisionScreenCalibrationStore } from "../manager-checks/screen-calibration.js";
import { SettingsService, type SettingsChangeReason } from "./settings-service.js";
import { ProviderNameConflictError, ProviderNotFoundError, type ProviderStore } from "./provider-store.js";
import { AppSettingsStore } from "./app-settings-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import { isRecord } from "../../../shared/guards.js";
import { ProviderInUseError } from "./provider-references.js";
import { drainChatToolResultsAsync, drainDatabaseRetentionAsync } from "../../platform/db/retention.js";
import type { Config, ProviderConfig } from "../../config.js";
import type { HttpClient } from "../../platform/http/http-client.js";
import type { CindyAuthStorage } from "../cindy/cindy-auth-store.js";
import { errorText } from "../../../shared/error-text.js";
import { redactSecrets } from "../../platform/text/text.js";
import { ConfigFileError } from "../../config/file-check.js";
import { INVALID_JSON, readJsonBody } from "../../platform/http/json-body.js";

/** Rows the manual cleanup materializes per chunk. Larger than the hourly pass's
 *  200 because nothing here has to yield to the event loop between chunks -- this
 *  is a foreground operation the user is waiting on -- and small enough that peak
 *  memory is a few hundred rows of content rather than the whole candidate set. */
const CLEANUP_CHUNK_ROWS = 500;
const activeStorageCleanups = new WeakSet<Database>();

export interface SettingsRoutesDeps {
  settingsService?: SettingsService;
  reloadConfig?: () => Config;
  onProviderRenamed?: (providerId: string, nextName: string) => Config;
  onProvidersReordered?: (ids: readonly string[], pinnedEmbeddingModel?: string | null) => Config;
  onSettingsChanged?: (event: { reason: SettingsChangeReason; providerId?: string }) => void;
  sse?: Pick<AgentSseEmitter, "emit">;
  providerStore?: ProviderStore;
  appSettingsStore?: AppSettingsStore;
  decisionCalibration?: DecisionScreenCalibrationStore;
  httpClient?: HttpClient;
  cindyAuthStore?: CindyAuthStorage;
  onKiloModelApis?: (connection: string, apis: ReadonlyMap<string, KiloApi>) => void;
  onOpenCodeModelApis?: (
    connection: string,
    apis: ReadonlyMap<string, OpenCodeWireApi>,
    provider?: ProviderConfig
  ) => void;
  store?: { db: Database };
  config?: Config;
  /** Test hook to customize the async yield between storage cleanup chunks. */
  storageCleanupYield?: () => Promise<void>;
}

/** The on-disk database file size (page_count * page_size), deliberately not
 *  sum(length(content)) over agent_messages: that sum is a logical count of
 *  column bytes that a vacuum cannot move, so reporting it would report a
 *  number that stays put whether a vacuum ran, failed, or was skipped --
 *  while the file size is both what the user's disk actually shows and the
 *  only one of the two a vacuum affects. Also far cheaper to compute (about
 *  a millisecond, where the sum scans a large table), since it reads two
 *  pragmas instead of scanning every row. Exported so the storage-cleanup
 *  test can pin this property against the real function rather than a
 *  hand-rolled duplicate query. */
export function measureDatabaseBytes(db: Database): number {
  const pageCount = (db.prepare("pragma page_count").get() as { page_count: number }).page_count;
  const pageSize = (db.prepare("pragma page_size").get() as { page_size: number }).page_size;
  return pageCount * pageSize;
}

export function mountSettingsRoutes(app: Hono, deps: SettingsRoutesDeps = {}) {
  const settings = deps.settingsService ?? new SettingsService({
    db: deps.store?.db,
    providerStore: deps.providerStore,
    appSettingsStore: deps.appSettingsStore,
    reloadConfig: deps.reloadConfig,
    onProviderRenamed: deps.onProviderRenamed,
    onProvidersReordered: deps.onProvidersReordered,
    onSettingsChanged: deps.onSettingsChanged,
    onQuotaUpdated: (entry) => deps.sse?.emit(SSE_EVENTS.acpQuotaUpdated, { entry }),
    onPinnedModelsChanged: (pinned) => deps.sse?.emit(SSE_EVENTS.pinnedModelsChanged, { pinned }),
    httpClient: deps.httpClient,
    cindyAuthStore: deps.cindyAuthStore,
    onKiloModelApis: deps.onKiloModelApis,
    onOpenCodeModelApis: deps.onOpenCodeModelApis
  });
  const pinnedStore = deps.appSettingsStore ?? (deps.store?.db ? new AppSettingsStore(deps.store.db) : null);
  const calibrationStore = deps.decisionCalibration ?? (deps.store?.db ? new DecisionScreenCalibrationStore(deps.store.db) : null);

  const configuredDecisionModelIds = (): string[] => {
    try {
      const payload = settings.getConfigPayload(false);
      const ids = new Set<string>();
      for (const [providerId, provider] of Object.entries(payload.models.providers)) {
        for (const model of provider.models) {
          if (model.kind === "decision" && model.id.trim()) ids.add(`${providerId}/${model.id.trim()}`);
        }
      }
      return Array.from(ids);
    } catch {
      return [];
    }
  };

  app.get(API_ROUTES.settingsDecisionCalibration, (c) => {
    if (!calibrationStore) {
      return c.json({ ok: false, error: "Decision calibration storage is unavailable." } satisfies DecisionScreenCalibrationResponseEnvelope, 503);
    }
    const configured = configuredDecisionModelIds();
    const known = Object.keys(calibrationStore.listCalibration());
    const ids = Array.from(new Set([...configured, ...known]));
    return c.json({
      ok: true,
      models: calibrationStore.listCalibration(ids),
      secondLook: settings.getDecisionScreenSecondLook()
    } satisfies DecisionScreenCalibrationResponseEnvelope);
  });

  app.post(API_ROUTES.settingsDecisionCalibrationReset, async (c) => {
    if (!calibrationStore) {
      return c.json({ ok: false, error: "Decision calibration storage is unavailable." } satisfies DecisionScreenCalibrationResponseEnvelope, 503);
    }
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || !isRecord(body)) {
      return c.json({ ok: false, error: "invalid JSON" } satisfies DecisionScreenCalibrationResponseEnvelope, 400);
    }
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if (!modelId) {
      return c.json({ ok: false, error: "modelId must be a non-empty string" } satisfies DecisionScreenCalibrationResponseEnvelope, 400);
    }
    let task: DecisionScreenTask | undefined;
    if (body.task !== undefined && body.task !== null) {
      if (typeof body.task !== "string" || !(DECISION_SCREEN_TASK_VALUES as readonly string[]).includes(body.task)) {
        return c.json({ ok: false, error: "task must be monitor_check or tool_review" } satisfies DecisionScreenCalibrationResponseEnvelope, 400);
      }
      task = body.task as DecisionScreenTask;
    }
    calibrationStore.reset(modelId, task);
    const configured = configuredDecisionModelIds();
    const known = Object.keys(calibrationStore.listCalibration());
    const ids = Array.from(new Set([...configured, ...known, modelId]));
    return c.json({
      ok: true,
      models: calibrationStore.listCalibration(ids),
      secondLook: settings.getDecisionScreenSecondLook()
    } satisfies DecisionScreenCalibrationResponseEnvelope);
  });

  app.get(API_ROUTES.settingsPinnedModels, (c) => {
    if (!pinnedStore) return c.json({ ok: false, error: "Pinned models storage is unavailable." } satisfies PinnedModelsResponseEnvelope, 503);
    return c.json({ ok: true, pinned: pinnedStore.getPinnedModels() } satisfies PinnedModelsResponseEnvelope);
  });

  app.put(API_ROUTES.settingsPinnedModels, async (c) => {
    if (!pinnedStore) return c.json({ ok: false, error: "Pinned models storage is unavailable." } satisfies PinnedModelsResponseEnvelope, 503);
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || !isRecord(body)) {
      return c.json({ ok: false, error: "invalid JSON" } satisfies PinnedModelsResponseEnvelope, 400);
    }
    try {
      if (Object.hasOwn(body, "ref")) {
        const ref = normalizePinnedModelRef(body.ref);
        if (!ref) return c.json({ ok: false, error: "ref must be a non-empty provider/model string" } satisfies PinnedModelsResponseEnvelope, 400);
        if (typeof body.pinned !== "boolean") {
          return c.json({ ok: false, error: "pinned must be a boolean" } satisfies PinnedModelsResponseEnvelope, 400);
        }
        const result = pinnedStore.setPinnedModel(ref, body.pinned);
        if (result.changed) deps.sse?.emit(SSE_EVENTS.pinnedModelsChanged, { pinned: result.pinned });
        return c.json({ ok: true, pinned: result.pinned } satisfies PinnedModelsResponseEnvelope);
      }
      if (Object.hasOwn(body, "pinned") && Array.isArray(body.pinned)) {
        const refs: string[] = [];
        for (const item of body.pinned) {
          const ref = normalizePinnedModelRef(item);
          if (!ref) {
            return c.json({ ok: false, error: "pinned entries must be non-empty provider/model strings" } satisfies PinnedModelsResponseEnvelope, 400);
          }
          refs.push(ref);
        }
        const result = pinnedStore.setPinnedModels(refs);
        if (result.changed) deps.sse?.emit(SSE_EVENTS.pinnedModelsChanged, { pinned: result.pinned });
        return c.json({ ok: true, pinned: result.pinned } satisfies PinnedModelsResponseEnvelope);
      }
      return c.json({ ok: false, error: "Expected { ref, pinned } or { pinned: string[] }" } satisfies PinnedModelsResponseEnvelope, 400);
    } catch (error) {
      return c.json({ ok: false, error: errorText(error) } satisfies PinnedModelsResponseEnvelope, 400);
    }
  });

  app.get(API_ROUTES.settingsConfig, (c) => {
    try {
      return c.json({
        ok: true,
        ...settings.getConfigPayload(false)
      } satisfies SettingsConfigResponseEnvelope);
    } catch (error) {
      // A hand edit the server would refuse: the page shows why.
      if (error instanceof ConfigFileError) return c.json({ ok: false, error: error.message }, 400);
      throw error;
    }
  });

  app.post(API_ROUTES.settingsConfig, (c) => jsonAction(c, (body) => settings.updateConfig(body)));

  app.post(API_ROUTES.settingsProviders, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON) return c.json({ ok: false, error: "invalid JSON" }, 400);
    try {
      return c.json({ ok: true, ...settings.createProvider(body) } satisfies ProviderMutationResponseEnvelope, 201);
    } catch (error) {
      return providerMutationError(c, error);
    }
  });

  // Before `:providerId`: no PATCH/DELETE route shares this path, but keep it
  // first so the literal segment never reads as an id.
  app.put(API_ROUTES.settingsProviderOrder, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON) return c.json({ ok: false, error: "invalid JSON" }, 400);
    try {
      return c.json({ ok: true, ...settings.reorderProviders(body) } satisfies ReorderProvidersResponseEnvelope);
    } catch (error) {
      return providerMutationError(c, error);
    }
  });

  app.patch(API_ROUTES.settingsProvider, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON) return c.json({ ok: false, error: "invalid JSON" }, 400);
    try {
      return c.json({
        ok: true,
        ...settings.updateProvider(c.req.param("providerId") ?? "", body)
      } satisfies ProviderMutationResponseEnvelope);
    } catch (error) {
      return providerMutationError(c, error);
    }
  });

  app.delete(API_ROUTES.settingsProvider, (c) => {
    try {
      return c.json({
        ok: true,
        ...settings.deleteProvider(c.req.param("providerId") ?? "")
      } satisfies DeleteProviderResponseEnvelope);
    } catch (error) {
      return providerMutationError(c, error);
    }
  });

  app.post(API_ROUTES.codexAuthStart, (c) => jsonAction(c, (body) => settings.startCodexLogin(body)));

  app.get(API_ROUTES.codexAuthStatus, (c) => {
    const requestId = c.req.query("requestId") ?? "";
    if (!requestId) return c.json({ ok: false, error: "requestId is required" }, 400);
    const status = settings.getCodexLoginStatus(requestId);
    if (!status) return c.json({ ok: false, error: "login request not found" }, 404);
    return c.json({ ok: true, ...status });
  });

  app.post(API_ROUTES.codexAuthComplete, (c) => jsonAction(c, (body) => settings.completeCodexLogin(body)));

  app.post(API_ROUTES.codexAuthCancel, (c) => jsonAction(c, (body) => settings.cancelCodexLogin(body)));

  app.post(API_ROUTES.codexAuthLogout, (c) => jsonAction(c, (body) => settings.logoutCodex(body)));

  app.get(API_ROUTES.cindyAuthProviders, async (c) => {
    const realm = c.req.query("realm") ?? "cn";
    const providerName = c.req.query("providerName")?.trim() || undefined;
    try {
      return c.json({ ok: true, ...(await settings.getCindyAuthProviders({ realm, providerName })) });
    } catch (error) {
      return c.json({ ok: false, error: redactSecrets(errorText(error)) }, 400);
    }
  });

  app.post(API_ROUTES.cindyAuthPhoneSend, (c) => jsonAction(c, (body) => settings.sendCindyPhoneCode(body)));

  app.post(API_ROUTES.cindyAuthPhoneVerify, (c) => jsonAction(c, (body) => settings.verifyCindyPhoneCode(body)));

  app.post(API_ROUTES.cindyAuthSsoDiscover, (c) => jsonAction(c, (body) => settings.discoverCindySso(body)));

  app.post(API_ROUTES.cindyAuthBrowserStart, (c) => jsonAction(c, (body) => settings.startCindyBrowserLogin(body)));

  app.get(API_ROUTES.cindyAuthBrowserStatus, (c) => {
    const requestId = c.req.query("requestId") ?? "";
    if (!requestId) return c.json({ ok: false, error: "requestId is required" }, 400);
    const status = settings.getCindyBrowserLoginStatus(requestId);
    if (!status) return c.json({ ok: false, error: "login request not found" }, 404);
    return c.json({ ok: true, ...status });
  });

  app.post(API_ROUTES.cindyAuthBrowserCancel, (c) => jsonAction(c, (body) => settings.cancelCindyBrowserLogin(body)));

  app.post(API_ROUTES.cindyAuthSelectAccount, (c) => jsonAction(c, (body) => settings.selectCindyAccount(body)));

  app.post(API_ROUTES.cindyAuthSsoVerify, (c) => jsonAction(c, (body) => settings.verifyCindySso(body)));

  app.post(API_ROUTES.cindyAuthLogout, (c) => jsonAction(c, (body) => settings.logoutCindy(body)));

  app.get(API_ROUTES.cindyBalance, async (c) => {
    const providerName = c.req.query("providerName")?.trim() ?? "";
    if (!providerName) return c.json({ ok: false, error: "providerName is required" }, 400);
    try {
      return c.json({ ok: true, ...(await settings.getCindyBalance(providerName)) });
    } catch (error) {
      return c.json({ ok: false, error: redactSecrets(errorText(error)) }, 400);
    }
  });

  app.post(API_ROUTES.settingsProviderProbeModels, (c) =>
    jsonAction(c, (body) => settings.probeProviderModels(body))
  );

  app.get(API_ROUTES.settingsProviderModels, async (c) => {
    const providerName = c.req.param("providerName") ?? "";
    const refresh = c.req.query("refresh") === "1";
    try {
      return c.json({
        ok: true,
        ...(await settings.listProviderModels(providerName, { refresh }))
      } satisfies ProviderModelsResponseEnvelope);
    } catch (error) {
      const message = redactSecrets(errorText(error));
      return c.json({ ok: false, error: message }, 400);
    }
  });

  app.post(API_ROUTES.settingsProviderCheck, (c) =>
    jsonAction(c, (body) =>
      settings.checkProvider(c.req.param("providerName") ?? "", { maxAgeMs: maxAgeMsFrom(body) })
    )
  );

  app.get(API_ROUTES.settingsAcpQuotas, async (c) => {
    const providerName = c.req.query("provider")?.trim() || undefined;
    const refresh = c.req.query("refresh") === "1";
    const cachedOnly = c.req.query("cachedOnly") === "1";
    const refreshStale = c.req.query("refreshStale") === "1";
    try {
      return c.json({
        ok: true,
        ...(await settings.listAcpQuotas({ providerName, refresh, cachedOnly, refreshStale }))
      } satisfies AcpQuotasResponseEnvelope);
    } catch (error) {
      return c.json({ ok: false, error: redactSecrets(errorText(error)) }, 400);
    }
  });

  app.get(API_ROUTES.storageStatus, (c) => {
    const db = deps.store?.db;
    if (!db) return c.json({ ok: false, error: "database unavailable" }, 503);
    return c.json({ ok: true, databaseBytes: measureDatabaseBytes(db) } satisfies StorageStatusResponse);
  });

  app.post(API_ROUTES.storageCleanup, async (c) => {
    // A second lock on a write that cannot be undone. The server already
    // refuses a write sent by a page of another site (sentByAnotherSite in
    // app/http-app.ts); this endpoint also asks for a content type a browser
    // only sends after a preflight, so it stays closed to other sites where
    // that check is turned off.
    const contentType = c.req.header("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return c.json({ ok: false, error: "content-type: application/json is required" }, 415);
    }

    const db = deps.store?.db;
    const retention = deps.config?.retention;
    if (!db || !retention) return c.json({ ok: false, error: "database unavailable" }, 503);
    if (activeStorageCleanups.has(db)) {
      return c.json({ ok: false, error: "storage cleanup is already in progress" }, 409);
    }

    // Exempt manual cleanup from Bun's HTTP idle timeout even when Hono is
    // mounted directly on Bun.serve (server.ts also sets this on entry).
    const bunServer = c.env as { timeout?: (request: Request, seconds: number) => void } | undefined;
    if (typeof bunServer?.timeout === "function") {
      bunServer.timeout(c.req.raw, 0);
    }

    activeStorageCleanups.add(db);
    try {
      const bytesBefore = measureDatabaseBytes(db);
      const now = new Date();
      // Both drains scan single-pass in bounded chunks and yield to the event
      // loop between writes/scan slices so HTTP and SSE stay responsive even
      // on multi-GB first-time backlogs.
      const truncated = await drainChatToolResultsAsync(db, {
        headChars: retention.chatToolResultHeadChars,
        chunkRows: CLEANUP_CHUNK_ROWS,
        ...(deps.storageCleanupYield ? { yieldFn: deps.storageCleanupYield } : {})
      });
      await drainDatabaseRetentionAsync(
        db,
        now,
        CLEANUP_CHUNK_ROWS,
        undefined,
        deps.storageCleanupYield
      );
      // Without this the file does not shrink -- freed pages are reused by later
      // writes rather than returned to the filesystem, which is exactly the
      // distinction measureDatabaseBytes above exists to report -- and
      // bytesBefore/bytesAfter would come back identical. Takes several seconds
      // on a large database.
      db.exec("vacuum");
      return c.json({
        ok: true, truncated, bytesBefore, bytesAfter: measureDatabaseBytes(db)
      } satisfies StorageCleanupResponse);
    } finally {
      activeStorageCleanups.delete(db);
    }
  });
}

/** How old a kept check may be to answer again; 0 (check now) unless given. */
function maxAgeMsFrom(body: unknown): number {
  const value = body && typeof body === "object" ? (body as { maxAgeMs?: unknown }).maxAgeMs : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// A POST whose JSON body goes to one settings call: its result merged into
// `ok: true`, or its error as a 400.
async function jsonAction(c: Context, run: (body: unknown) => object | Promise<object>) {
  const body = await readJsonBody(c);
  if (body === INVALID_JSON) return c.json({ ok: false, error: "invalid JSON" }, 400);
  try {
    return c.json({ ok: true, ...(await run(body)) });
  } catch (error) {
    if (error instanceof ProviderNameConflictError) {
      return c.json({ ok: false, error: error.message }, 409);
    }
    return c.json({ ok: false, error: redactSecrets(errorText(error)) }, 400);
  }
}

function providerMutationError(c: Context, error: unknown) {
  if (error instanceof ProviderNotFoundError) {
    return c.json({ ok: false, error: error.message }, 404);
  }
  if (error instanceof ProviderNameConflictError) {
    return c.json({ ok: false, error: error.message }, 409);
  }
  if (error instanceof ProviderInUseError) {
    return c.json({ ok: false, error: error.message, references: error.references }, 409);
  }
  return c.json({ ok: false, error: redactSecrets(errorText(error)) }, 400);
}

const MAX_PINNED_REF_LENGTH = 512;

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
