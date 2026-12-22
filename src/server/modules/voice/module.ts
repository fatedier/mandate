import { initializeVoiceSchema } from "./schema.js";
import {
  mountVoiceCallRoutes,
  mountVoiceCheckRoute,
  mountVoicePreviewRoute,
  mountVoiceRoute,
  mountVoiceTestWsRoute
} from "./voice-routes.js";
import type { MandateModule } from "../module.js";

export const voiceModule: MandateModule = {
  id: "voice",
  schema: [initializeVoiceSchema],
  mountRoutes: (app, { deps, upgradeWebSocket }) => {
    mountVoiceRoute(app, upgradeWebSocket, {
      buildCall: deps.buildVoiceCall,
      ...(deps.voiceCallStore ? { lookupEndedActivation: (id) => deps.voiceCallStore!.getLatestActivationOutcome(id) } : {})
    });
    if (deps.voiceCallStore) mountVoiceCallRoutes(app, deps.voiceCallStore);
    mountVoiceCheckRoute(app, { getConfig: () => deps.config });
    mountVoicePreviewRoute(app, { getConfig: () => deps.config });
    mountVoiceTestWsRoute(app, upgradeWebSocket, { getConfig: () => deps.config });
  }
};
