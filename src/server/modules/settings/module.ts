import { mountSettingsRoutes } from "./settings-routes.js";
import { initializeSettingsSchema } from "./schema.js";
import { globalHttpClient } from "../../platform/http/http-client.js";
import type { MandateModule } from "../module.js";

export const settingsModule: MandateModule = {
  id: "settings",
  schema: [initializeSettingsSchema],
  mountRoutes: (app, { deps }) => mountSettingsRoutes(app, {
    reloadConfig: deps.reloadConfig,
    onProviderRenamed: deps.onProviderRenamed,
    onSettingsChanged: deps.onSettingsChanged,
    providerStore: deps.providerStore,
    appSettingsStore: deps.appSettingsStore,
    store: deps.store,
    config: deps.config,
    // Live provider model listing; tests construct the service without a
    // client and stay on the configured-only path by design.
    httpClient: globalHttpClient,
    onKiloModelApis: deps.kiloModelApis ? (connection, apis) => deps.kiloModelApis!.accept(connection, apis) : undefined
  })
};
