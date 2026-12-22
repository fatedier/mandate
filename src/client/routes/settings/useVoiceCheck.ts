import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-paths";
import { errorText } from "@shared/error-text";
import type { VoiceCheckResponseEnvelope, VoiceCheckResult } from "@shared/api/settings";
import type { SettingsConfigResponse, VoiceProviderType } from "@shared/settings";
import { readJson } from "./settings-api";

type CheckState =
  | { phase: "idle" }
  | { phase: "checking"; provider: VoiceProviderType }
  | { phase: "done"; provider: VoiceProviderType; result: VoiceCheckResult; config: SettingsConfigResponse };

/** Live voice WebSocket handshake check for a specific saved voice provider,
 *  run only when asked. Its answer holds for the saved settings and provider it
 *  ran with; a save or provider switch drops it. */
export function useVoiceCheck(config: SettingsConfigResponse | null, provider: VoiceProviderType) {
  const [state, setState] = useState<CheckState>({ phase: "idle" });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, [provider]);

  const run = useCallback(() => {
    if (!config) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ phase: "checking", provider });
    void runVoiceCheckRequest(provider, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setState({ phase: "done", provider, result, config });
    });
  }, [config, provider]);

  const checking = state.phase === "checking" && state.provider === provider;
  const result = state.phase === "done" && state.provider === provider && state.config === config ? state.result : null;
  return { checking, result, run };
}

async function runVoiceCheckRequest(provider: VoiceProviderType, signal: AbortSignal): Promise<VoiceCheckResult> {
  try {
    const res = await fetch(api.settingsVoiceCheck, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
      signal
    });
    const body = await readJson<Extract<VoiceCheckResponseEnvelope, { ok: true }>>(res);
    if (body.result === "works") {
      return { result: "works", ms: body.ms, model: body.model };
    }
    if (body.result === "unchecked") {
      return { result: "unchecked", reason: body.reason };
    }
    return { result: "failed", kind: body.kind, message: body.message };
  } catch (err) {
    return { result: "failed", kind: "network", message: errorText(err) };
  }
}
