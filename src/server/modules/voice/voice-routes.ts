import type { Hono } from "hono";
import type { UpgradeWebSocket } from "hono/ws";
import { API_ROUTES } from "../../../shared/api-contracts.js";
import { VOICE_PATH, VoiceSessionGateway, type VoiceRouteDeps } from "./voice-gateway.js";
import type { VoiceCallStore } from "./voice-call-store.js";

/** Mounts GET /api/voice/ws as a WebSocket upgrade. Every session is the
 *  personal agent's, in its one thread. Single-tenant: a new connection takes
 *  over and the prior connection receives a `superseded` event before being
 *  closed. */
export function mountVoiceRoute(
  app: Hono,
  upgradeWebSocket: UpgradeWebSocket,
  deps: VoiceRouteDeps
): void {
  const gateway = new VoiceSessionGateway(deps);
  // ?activation= names the voice turn-on: a reconnect with the same one
  // continues it (its limits' clocks, what came back meanwhile).
  app.get(VOICE_PATH, upgradeWebSocket((c) => gateway.createHandlers({ activationId: c.req.query("activation") ?? null })));
}

/** Mounts read-only HTTP routes for voice call transcripts (`GET /api/voice/calls/:id`). */
export function mountVoiceCallRoutes(
  app: Hono,
  callStore: Pick<VoiceCallStore, "getCall">
): void {
  app.get(API_ROUTES.voiceCall, (c) => {
    const id = c.req.param("id");
    const detail = callStore.getCall(id);
    if (!detail) return c.json({ error: "voice call not found" }, 404);
    return c.json(detail);
  });
}
