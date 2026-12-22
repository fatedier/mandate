import type { Hono } from "hono";
import type { UpgradeWebSocket } from "hono/ws";
import {
  API_ROUTES,
  type VoiceCheckResponseEnvelope,
  type VoicePreviewResponseEnvelope
} from "../../../shared/api-contracts.js";
import { VOICE_PROVIDER_TYPE_VALUES, type VoiceProviderType } from "../../../shared/settings.js";
import type { Config } from "../../config.js";
import { VOICE_PATH, VoiceSessionGateway, type VoiceRouteDeps } from "./voice-gateway.js";
import type { VoiceCallStore } from "./voice-call-store.js";
import { checkVoiceConnection, type CheckVoiceConnectionOptions } from "./voice-check.js";
import { previewVoiceSample, type PreviewVoiceOptions } from "./voice-preview.js";
import { createVoiceTestWsHandlers, type VoiceTestWsOptions } from "./voice-test-ws.js";

const VOICE_PROVIDER_SET: ReadonlySet<string> = new Set(VOICE_PROVIDER_TYPE_VALUES);
const MAX_OVERRIDE_LEN = 128;

function resolveVoiceConfigForProvider(
  voice: Config["voice"],
  provider: VoiceProviderType | null,
  overrides: { voice?: string; model?: string } = {}
): Config["voice"] {
  let base: Config["voice"];
  if (!provider || provider === voice.provider) {
    base = voice;
  } else if (provider === "qwen") {
    const qwen = voice.profiles.qwen;
    base = {
      ...voice,
      provider: "qwen",
      providerType: "qwen",
      endpoint: "custom",
      region: qwen.region,
      workspaceId: qwen.workspaceId,
      baseURL: qwen.baseURL,
      deployment: "",
      model: qwen.model,
      voice: qwen.voice,
      proxy: qwen.proxy,
      delegationMode: qwen.delegationMode,
      delegationModel: qwen.delegationModel,
      delegationReasoningEffort: "provider-default",
      delegationWebSearch: qwen.delegationWebSearch,
      apiKey: qwen.apiKey
    };
  } else {
    const openai = voice.profiles.openai;
    base = {
      ...voice,
      provider: "openai",
      providerType: "openai",
      endpoint: openai.endpoint,
      region: "cn-beijing",
      workspaceId: "",
      baseURL: openai.baseURL,
      deployment: openai.deployment,
      model: openai.model,
      voice: openai.voice,
      proxy: openai.proxy,
      delegationMode: openai.delegationMode,
      delegationModel: openai.delegationModel,
      delegationReasoningEffort: openai.delegationReasoningEffort,
      delegationWebSearch: openai.delegationWebSearch,
      apiKey: openai.apiKey
    };
  }

  const nextVoice = overrides.voice?.trim();
  const nextModel = overrides.model?.trim();
  if (!nextVoice && !nextModel) return base;
  return {
    ...base,
    ...(nextVoice ? { voice: nextVoice } : {}),
    ...(nextModel ? { model: nextModel } : {})
  };
}

function parseProviderParam(raw: unknown): { ok: true; value: VoiceProviderType | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string" || !VOICE_PROVIDER_SET.has(raw.trim().toLowerCase())) {
    return { ok: false, error: `Unsupported voice provider: ${String(raw)}` };
  }
  return { ok: true, value: raw.trim().toLowerCase() as VoiceProviderType };
}

function parseOptionalOverride(raw: unknown, label: string): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true };
  if (typeof raw !== "string") return { ok: false, error: `${label} must be a string.` };
  const trimmed = raw.trim();
  if (trimmed.length > MAX_OVERRIDE_LEN) {
    return { ok: false, error: `${label} is too long.` };
  }
  return { ok: true, ...(trimmed ? { value: trimmed } : {}) };
}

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

/** Mounts `POST /api/settings/voice/check` to test the saved live voice
 *  WebSocket endpoint and credentials with a single handshake. */
export function mountVoiceCheckRoute(
  app: Hono,
  deps: {
    getConfig: () => Config;
    check?: (
      voice: Config["voice"],
      opts?: CheckVoiceConnectionOptions
    ) => ReturnType<typeof checkVoiceConnection>;
  }
): void {
  const runCheck = deps.check ?? checkVoiceConnection;
  app.post(API_ROUTES.settingsVoiceCheck, async (c) => {
    let rawProvider: unknown = c.req.query("provider");
    if (rawProvider === undefined) {
      const contentType = c.req.header("content-type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          const body = (await c.req.json()) as { provider?: unknown } | null;
          if (body && typeof body === "object" && "provider" in body) {
            rawProvider = body.provider;
          }
        } catch {
          return c.json({ ok: false, error: "Invalid JSON body." } satisfies VoiceCheckResponseEnvelope, 400);
        }
      }
    }

    const parsedProvider = parseProviderParam(rawProvider);
    if (!parsedProvider.ok) {
      return c.json({ ok: false, error: parsedProvider.error } satisfies VoiceCheckResponseEnvelope, 400);
    }

    const voiceCfg = resolveVoiceConfigForProvider(deps.getConfig().voice, parsedProvider.value);
    const result = await runCheck(voiceCfg, { signal: c.req.raw.signal });
    return c.json({ ok: true, ...result } satisfies VoiceCheckResponseEnvelope);
  });
}

/** Mounts `POST /api/settings/voice/preview` to synthesize one short WAV clip
 *  for a saved voice provider (optionally overriding draft voice/model). */
export function mountVoicePreviewRoute(
  app: Hono,
  deps: {
    getConfig: () => Config;
    preview?: (
      voice: Config["voice"],
      opts?: PreviewVoiceOptions
    ) => ReturnType<typeof previewVoiceSample>;
  }
): void {
  const runPreview = deps.preview ?? previewVoiceSample;
  app.post(API_ROUTES.settingsVoicePreview, async (c) => {
    let body: Record<string, unknown> = {};
    const contentType = c.req.header("content-type") ?? "";
    if (contentType.includes("application/json")) {
      try {
        const parsed = (await c.req.json()) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body." } satisfies VoicePreviewResponseEnvelope, 400);
      }
    }

    const parsedProvider = parseProviderParam(body.provider ?? c.req.query("provider"));
    if (!parsedProvider.ok) {
      return c.json({ ok: false, error: parsedProvider.error } satisfies VoicePreviewResponseEnvelope, 400);
    }
    const parsedVoice = parseOptionalOverride(body.voice, "voice");
    if (!parsedVoice.ok) {
      return c.json({ ok: false, error: parsedVoice.error } satisfies VoicePreviewResponseEnvelope, 400);
    }
    const parsedModel = parseOptionalOverride(body.model, "model");
    if (!parsedModel.ok) {
      return c.json({ ok: false, error: parsedModel.error } satisfies VoicePreviewResponseEnvelope, 400);
    }

    const voiceCfg = resolveVoiceConfigForProvider(deps.getConfig().voice, parsedProvider.value, {
      voice: parsedVoice.value,
      model: parsedModel.value
    });
    const result = await runPreview(voiceCfg, { signal: c.req.raw.signal });
    return c.json({ ok: true, ...result } satisfies VoicePreviewResponseEnvelope);
  });
}

/** Mounts `GET /api/settings/voice/test-ws` for an ephemeral Settings test call
 *  that never touches SQLite, Personal Agent history, or workspace tools. */
export function mountVoiceTestWsRoute(
  app: Hono,
  upgradeWebSocket: UpgradeWebSocket,
  deps: {
    getConfig: () => Config;
    provider?: VoiceTestWsOptions["provider"];
    maxDurationMs?: number;
    idleTimeoutMs?: number;
  }
): void {
  app.get(
    API_ROUTES.settingsVoiceTestWs,
    upgradeWebSocket((c) => {
      const parsedProvider = parseProviderParam(c.req.query("provider"));
      const parsedVoice = parseOptionalOverride(c.req.query("voice"), "voice");
      const parsedModel = parseOptionalOverride(c.req.query("model"), "model");
      if (!parsedProvider.ok || !parsedVoice.ok || !parsedModel.ok) {
        const validationError = !parsedProvider.ok
          ? parsedProvider.error
          : !parsedVoice.ok
            ? parsedVoice.error
            : !parsedModel.ok
              ? parsedModel.error
              : "Invalid voice test parameters.";
        return {
          onOpen: (_event: unknown, ws: { send: (data: string) => void; close: (code?: number, reason?: string) => void }) => {
            try {
              ws.send(JSON.stringify({ type: "error", message: validationError, recoverable: false }));
              ws.send(JSON.stringify({ type: "closed", reason: "invalid-request", message: validationError }));
              ws.close(1008, "invalid-request");
            } catch {
              // Ignore closed socket.
            }
          }
        };
      }
      const voiceCfg = resolveVoiceConfigForProvider(
        deps.getConfig().voice,
        parsedProvider.value,
        {
          voice: parsedVoice.value,
          model: parsedModel.value
        }
      );
      return createVoiceTestWsHandlers({
        voiceCfg,
        ...(deps.provider ? { provider: deps.provider } : {}),
        ...(deps.maxDurationMs !== undefined ? { maxDurationMs: deps.maxDurationMs } : {}),
        ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {})
      });
    })
  );
}
