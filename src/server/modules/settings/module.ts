import { mountSettingsRoutes } from "./settings-routes.js";
import { initializeSettingsSchema } from "./schema.js";
import { initializeDecisionScreenCalibrationSchema } from "../manager-checks/screen-calibration.js";
import { globalHttpClient } from "../../platform/http/http-client.js";
import type { MandateModule } from "../module.js";

export const settingsModule: MandateModule = {
  id: "settings",
  schema: [initializeSettingsSchema, initializeDecisionScreenCalibrationSchema],
  mountRoutes: (app, { deps }) => mountSettingsRoutes(app, {
    settingsService: deps.settingsService,
    reloadConfig: deps.reloadConfig,
    onProviderRenamed: deps.onProviderRenamed,
    onProvidersReordered: deps.onProvidersReordered,
    onSettingsChanged: deps.onSettingsChanged,
    sse: deps.sse,
    providerStore: deps.providerStore,
    appSettingsStore: deps.appSettingsStore,
    decisionCalibration: deps.decisionCalibration,
    store: deps.store,
    config: deps.config,
    // Live provider model listing; tests construct the service without a
    // client and stay on the configured-only path by design.
    httpClient: globalHttpClient,
    onKiloModelApis: deps.kiloModelApis ? (connection, apis) => deps.kiloModelApis!.accept(connection, apis) : undefined,
    onOpenCodeModelApis: deps.opencodeModelApis
      ? (connection, apis, provider) => deps.opencodeModelApis!.accept(connection, apis, provider)
      : undefined
  })
};
