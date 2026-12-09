import { useState } from "react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { VoiceCheckResult } from "@shared/api/settings";
import { providerProxyModeOf } from "@shared/settings";
import { PROVIDER_PROXY_MODE_OPTIONS } from "./provider-form";
import { useSaveUnit, useSettingsConfig } from "./settings-config";
import { SecretField, SelectField, TextField } from "./settings-fields";
import { SettingRow } from "./SettingRow";
import { SettingsSection } from "./SettingsSection";
import { StatusChip } from "./SettingsStatus";
import { useVoiceCheck } from "./useVoiceCheck";
import {
  VOICE_CUSTOM_OPTION_VALUE,
  buildVoiceConnectionPatch,
  buildVoiceIdentityPatch,
  buildVoiceSessionPatch,
  isPresetVoice,
  serializeVoiceConnectionForm,
  voiceConnectionFormFromConfig,
  voiceIdentityFormFromConfig,
  voiceLanguageOptions,
  voicePresetOptions,
  voiceSessionFormFromConfig,
  voiceStatus,
  type VoiceEndpointMode
} from "./voice-settings-model";

const STATUS_CHIP = {
  ready: { tone: "ready", label: "Ready" },
  unconfigured: { tone: "idle", label: "Not configured" }
} as const;

const VOICE_PRESET_SELECT_OPTIONS = voicePresetOptions();

/** Voice settings: three focused save units — speaking identity, live
 *  WebSocket connection (independent of Providers), and call session limits. */
export function VoicePane() {
  return (
    <div className="flex flex-col gap-4">
      <VoiceIdentityBlock />
      <VoiceConnectionBlock />
      <VoiceSessionBlock />
    </div>
  );
}

function VoiceIdentityBlock() {
  const { config } = useSettingsConfig();
  const unit = useSaveUnit({
    derive: voiceIdentityFormFromConfig,
    buildPatch: buildVoiceIdentityPatch
  });
  const form = unit.form;
  const savedVoice = config?.voice.voice ?? "";
  // Tracks explicit dropdown mode choices for the current savedVoice; stays
  // decoupled from live text edits so typing a preset prefix (e.g. "marin" on
  // the way to "marin-custom") never unmounts the custom voice input.
  const [customChoice, setCustomChoice] = useState<{ savedVoice: string; open: boolean } | null>(null);

  if (!form || !config) return null;

  const status = STATUS_CHIP[voiceStatus(config)];
  const showCustomInput =
    customChoice && customChoice.savedVoice === savedVoice
      ? customChoice.open
      : !isPresetVoice(savedVoice);
  const selectValue = showCustomInput ? VOICE_CUSTOM_OPTION_VALUE : form.voice.trim();

  return (
    <SettingsSection
      title="Voice"
      description="How Mandate speaks and listens during live voice calls."
      headerSlot={<StatusChip tone={status.tone} label={status.label} />}
      rows
      footer={unit.footer}
    >
      <SettingRow anchor="voice-voice" label="Voice" description="Speaking timbre for live replies.">
        <div className="flex flex-col gap-2">
          <SelectField
            ariaLabel="Voice"
            value={selectValue}
            options={VOICE_PRESET_SELECT_OPTIONS}
            onChange={(next) => {
              if (next === VOICE_CUSTOM_OPTION_VALUE) {
                setCustomChoice({ savedVoice, open: true });
                return;
              }
              setCustomChoice({ savedVoice, open: false });
              unit.setForm((prev) => ({ ...prev, voice: next }));
            }}
          />
          {showCustomInput ? (
            <TextField
              ariaLabel="Custom voice name"
              value={form.voice}
              mono
              placeholder="e.g. marin"
              onChange={(voice) => unit.setForm((prev) => ({ ...prev, voice }))}
            />
          ) : null}
        </div>
      </SettingRow>
      <SettingRow
        anchor="voice-language"
        label="Language"
        description="Preferred spoken language, or Automatic to follow what you speak."
        hint={
          <p>
            Tool lookups and handoffs during calls use the Voice assistant route in{" "}
            <NavButton
              to="/settings?tab=routing"
              className="inline text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              Settings → Routing
            </NavButton>
            .
          </p>
        }
      >
        <SelectField
          ariaLabel="Voice language"
          value={form.language}
          options={voiceLanguageOptions(form.language)}
          onChange={(language) => unit.setForm((prev) => ({ ...prev, language }))}
        />
      </SettingRow>
    </SettingsSection>
  );
}

function VoiceConnectionBlock() {
  const { config, saving } = useSettingsConfig();
  const unit = useSaveUnit({
    derive: voiceConnectionFormFromConfig,
    buildPatch: buildVoiceConnectionPatch,
    serialize: serializeVoiceConnectionForm
  });
  const check = useVoiceCheck(config);
  const form = unit.form;
  if (!form || !config) return null;

  const savedReady = voiceStatus(config) === "ready";
  const canCheck = savedReady && !unit.footer.dirty && !saving && !check.checking;
  const baselineProxyMode = providerProxyModeOf(config.voice.proxy);
  const baselineProxy = baselineProxyMode === "custom" ? (config.voice.proxy ?? "").trim() : "";
  const showProxyAuthHint =
    form.proxyMode === "custom" &&
    form.proxyAuthConfigured &&
    baselineProxyMode === "custom" &&
    form.proxy.trim() === baselineProxy;

  const endpointDescription =
    form.endpointMode === "openai" ? (
      <>
        Connects to <span className="font-mono">wss://api.openai.com/v1/live/sessions</span>.
      </>
    ) : form.endpointMode === "azure" ? (
      "Uses Azure OpenAI Foundry Live WebSocket and api-key authentication."
    ) : (
      "Uses a custom OpenAI-compatible Live WebSocket gateway."
    );

  return (
    <SettingsSection
      title="Connection"
      description="Where live voice connects, which model it runs, and how it authenticates."
      rows
      footer={unit.footer}
    >
      <SettingRow anchor="voice-endpoint" label="Endpoint" description={endpointDescription} fit="auto">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          aria-label="Voice endpoint"
          value={form.endpointMode}
          onValueChange={(value) => {
            if (!value) return;
            const endpointMode = value as VoiceEndpointMode;
            unit.setForm((prev) => ({ ...prev, endpointMode }));
          }}
        >
          <ToggleGroupItem value="openai" aria-label="OpenAI endpoint">
            OpenAI
          </ToggleGroupItem>
          <ToggleGroupItem value="azure" aria-label="Azure endpoint">
            Azure
          </ToggleGroupItem>
          <ToggleGroupItem value="custom" aria-label="Custom URL endpoint">
            Custom URL
          </ToggleGroupItem>
        </ToggleGroup>
      </SettingRow>

      {form.endpointMode !== "openai" ? (
        <SettingRow
          anchor="voice-base-url"
          label={form.endpointMode === "azure" ? "Azure WebSocket URL" : "WebSocket URL"}
          description={
            form.endpointMode === "azure"
              ? "Your Azure Foundry Live sessions endpoint."
              : "Full wss:// URL of your Live API gateway."
          }
          stacked
        >
          <TextField
            ariaLabel={form.endpointMode === "azure" ? "Azure WebSocket URL" : "Voice WebSocket URL"}
            value={form.baseURL}
            mono
            placeholder={
              form.endpointMode === "azure"
                ? "wss://<resource>.openai.azure.com/openai/v1/live/sessions"
                : "wss://gateway.example.com/v1/live/sessions"
            }
            onChange={(baseURL) => unit.setForm((prev) => ({ ...prev, baseURL }))}
          />
        </SettingRow>
      ) : null}

      {form.endpointMode === "azure" ? (
        <SettingRow
          anchor="voice-deployment"
          label="Deployment"
          description="Azure deployment name. Leave blank to use the model ID."
          fit="wide"
        >
          <TextField
            ariaLabel="Deployment"
            value={form.deployment}
            mono
            placeholder={form.model.trim() || "gpt-live-1"}
            onChange={(deployment) => unit.setForm((prev) => ({ ...prev, deployment }))}
          />
        </SettingRow>
      ) : null}

      <SettingRow
        anchor="voice-model"
        label="Model"
        description={
          form.endpointMode === "custom"
            ? "Live audio model ID (include any gateway prefix)."
            : "Live audio model ID."
        }
        fit="wide"
      >
        <TextField
          ariaLabel="Voice model"
          value={form.model}
          mono
          placeholder="gpt-live-1"
          onChange={(model) => unit.setForm((prev) => ({ ...prev, model }))}
        />
      </SettingRow>

      <SettingRow
        anchor="voice-api-key"
        label="API key"
        description={
          form.endpointMode === "azure" ? (
            <>
              Sent as the Azure <span className="font-mono">api-key</span> header.
            </>
          ) : (
            "API key used to authenticate live voice calls."
          )
        }
        fit="wide"
      >
        <SecretField
          configured={config.voice.apiKeyConfigured}
          value={form.apiKey}
          clear={form.clearApiKey}
          onValueChange={(apiKey) => unit.setForm((prev) => ({ ...prev, apiKey }))}
          onClearChange={(clearApiKey) => unit.setForm((prev) => ({ ...prev, clearApiKey }))}
        />
      </SettingRow>

      <SettingRow
        anchor="voice-proxy"
        label="Proxy"
        description="Route voice calls through a specific proxy, or bypass the system proxy."
        fit="wide"
      >
        <SelectField
          ariaLabel="Voice proxy mode"
          value={form.proxyMode}
          options={PROVIDER_PROXY_MODE_OPTIONS}
          onChange={(proxyMode) => unit.setForm((prev) => ({ ...prev, proxyMode, clearProxyAuth: false }))}
        />
      </SettingRow>

      {form.proxyMode === "custom" ? (
        <SettingRow
          anchor="voice-proxy-url"
          label="Proxy URL"
          description="Supports http://, https://, socks5://, and socks5h:// (optional user:pass@)."
          fit="wide"
          hint={
            showProxyAuthHint ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {form.clearProxyAuth
                    ? "Saved proxy credentials will be removed when you save."
                    : "Saved proxy credentials are kept — include user:pass@ in the URL to replace them."}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => unit.setForm((prev) => ({ ...prev, clearProxyAuth: !prev.clearProxyAuth }))}
                >
                  {form.clearProxyAuth ? "Keep credentials" : "Remove credentials"}
                </Button>
              </div>
            ) : undefined
          }
        >
          <TextField
            ariaLabel="Voice proxy URL"
            value={form.proxy}
            mono
            placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
            onChange={(proxy) => unit.setForm((prev) => ({ ...prev, proxy, clearProxyAuth: false }))}
          />
        </SettingRow>
      ) : null}

      <SettingRow
        anchor="voice-check"
        label="Check connection"
        description="Opens one live WebSocket handshake and closes immediately — no microphone used."
        fit="auto"
      >
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          {check.result && !unit.footer.dirty ? <VoiceCheckStatus result={check.result} /> : null}
          <Button type="button" size="xs" variant="outline" disabled={!canCheck} onClick={check.run}>
            {check.checking ? "Checking…" : unit.footer.dirty ? "Save to check" : "Check connection"}
          </Button>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

function VoiceCheckStatus({ result }: { result: VoiceCheckResult }) {
  if (result.result === "works") {
    return (
      <span data-slot="voice-check-result" className="text-xs text-live">
        Ready · handshake OK ({result.ms} ms)
      </span>
    );
  }
  if (result.result === "unchecked") {
    return (
      <span data-slot="voice-check-result" className="text-xs text-muted-foreground">
        {result.reason === "no-model" ? "Set a model first." : "Set an API key first."}
      </span>
    );
  }
  return (
    <span data-slot="voice-check-result" className="break-words text-xs text-destructive">
      Connection failed: {result.message}
    </span>
  );
}

function VoiceSessionBlock() {
  const unit = useSaveUnit({
    derive: voiceSessionFormFromConfig,
    buildPatch: buildVoiceSessionPatch
  });
  const form = unit.form;
  if (!form) return null;

  return (
    <SettingsSection
      title="Session"
      description="Timeouts and conversation history carried into a new call."
      rows
      footer={unit.footer}
    >
      <SettingRow
        anchor="voice-idle"
        label="Idle timeout"
        description="Hang up after this long without speech. Set 0 for no limit."
      >
        <TextField
          ariaLabel="Idle timeout"
          value={form.idleTimeoutMinutes}
          suffix="min"
          onChange={(idleTimeoutMinutes) => unit.setForm((prev) => ({ ...prev, idleTimeoutMinutes }))}
        />
      </SettingRow>
      <SettingRow
        anchor="voice-max"
        label="Max session length"
        description="Maximum total call duration. Set 0 for no limit."
      >
        <TextField
          ariaLabel="Max session length"
          value={form.maxSessionMinutes}
          suffix="min"
          onChange={(maxSessionMinutes) => unit.setForm((prev) => ({ ...prev, maxSessionMinutes }))}
        />
      </SettingRow>
      <SettingRow
        anchor="voice-context"
        label="Context messages"
        description="Recent chat turns preloaded when a call starts. Set 0 to start fresh."
      >
        <TextField
          ariaLabel="Context messages"
          value={form.contextMessageCount}
          suffix="turns"
          onChange={(contextMessageCount) => unit.setForm((prev) => ({ ...prev, contextMessageCount }))}
        />
      </SettingRow>
    </SettingsSection>
  );
}
