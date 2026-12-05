import { useSaveUnit, useSettingsConfig } from "./settings-config";
import { SecretField, SelectField, TextField } from "./settings-fields";
import { SettingRow, SettingSubGroup } from "./SettingRow";
import { SettingsSection } from "./SettingsSection";
import { StatusChip } from "./SettingsStatus";
import {
  buildVoicePayload,
  formFromConfig as voiceFormFromConfig,
  voiceLanguageOptions,
  voiceProviderOptions,
  voiceStatus
} from "./voice-settings-model";

const STATUS_CHIP = {
  ready: { tone: "ready", label: "Ready" },
  unconfigured: { tone: "idle", label: "Not configured" }
} as const;

/** Voice pane: one save unit over the whole voice session form. */
export function VoicePane() {
  const { config } = useSettingsConfig();
  const unit = useSaveUnit({
    derive: voiceFormFromConfig,
    buildPatch: buildVoicePayload
  });
  const form = unit.form;
  if (!form || !config) return null;

  const status = STATUS_CHIP[voiceStatus(config, form)];

  return (
    <div className="flex flex-col gap-4">
      <SettingsSection
        title="Voice"
        description="Voice model and session limits for talking to Mandate."
        headerSlot={<StatusChip tone={status.tone} label={status.label} />}
        rows
        footer={unit.footer}
      >
        <SettingRow anchor="voice-provider" label="Provider">
          <SelectField
            ariaLabel="Voice provider"
            value={form.provider}
            options={voiceProviderOptions(config, form.provider)}
            onChange={(provider) => unit.setForm((prev) => ({ ...prev, provider }))}
          />
        </SettingRow>
        <SettingRow anchor="voice-model" label="Model">
          <TextField
            ariaLabel="Voice model"
            value={form.model}
            mono
            placeholder="gpt-live-1"
            onChange={(model) => unit.setForm((prev) => ({ ...prev, model }))}
          />
        </SettingRow>
        <SettingRow anchor="voice-voice" label="Voice" description="The speaking voice to use.">
          <TextField
            ariaLabel="Voice"
            value={form.voice}
            mono
            onChange={(voice) => unit.setForm((prev) => ({ ...prev, voice }))}
          />
        </SettingRow>
        <SettingRow anchor="voice-language" label="Language">
          <SelectField
            ariaLabel="Voice language"
            value={form.language}
            options={voiceLanguageOptions(form.language)}
            onChange={(language) => unit.setForm((prev) => ({ ...prev, language }))}
          />
        </SettingRow>

        <SettingRow
          anchor="voice-base-url"
          label="Voice base URL"
          description="Blank uses OpenAI. An Azure address switches to Azure's key and deployment."
        >
          <TextField
            ariaLabel="Voice base URL"
            value={form.baseURL}
            placeholder="wss://api.openai.com/v1/live/sessions"
            mono
            onChange={(baseURL) => unit.setForm((prev) => ({ ...prev, baseURL }))}
          />
        </SettingRow>
        <SettingRow anchor="voice-deployment" label="Deployment" description="Azure only. Blank uses the model name.">
          <TextField
            ariaLabel="Deployment"
            value={form.deployment}
            onChange={(deployment) => unit.setForm((prev) => ({ ...prev, deployment }))}
          />
        </SettingRow>
        <SettingRow anchor="voice-api-key" label="API key">
          <SecretField
            configured={config.voice.apiKeyConfigured}
            value={form.apiKey}
            clear={form.clearApiKey}
            onValueChange={(apiKey) => unit.setForm((prev) => ({ ...prev, apiKey }))}
            onClearChange={(clearApiKey) => unit.setForm((prev) => ({ ...prev, clearApiKey }))}
          />
        </SettingRow>

        {/* Session limits are three numbers that only make sense together, so
            they share one row rather than claiming three. */}
        <SettingSubGroup label="Session limits">
          <div className="grid gap-3 sm:grid-cols-3">
            <div id="setting-voice-idle" className="scroll-mt-4">
              <TextField
                label="Idle timeout"
                value={form.idleTimeoutMinutes}
                suffix="min"
                hint="Stops voice after this long without you speaking. 0 means no limit."
                onChange={(idleTimeoutMinutes) =>
                  unit.setForm((prev) => ({ ...prev, idleTimeoutMinutes }))
                }
              />
            </div>
            <div id="setting-voice-max" className="scroll-mt-4">
              <TextField
                label="Max length"
                value={form.maxSessionMinutes}
                suffix="min"
                hint="Stops voice after this long in total. 0 means no limit."
                onChange={(maxSessionMinutes) =>
                  unit.setForm((prev) => ({ ...prev, maxSessionMinutes }))
                }
              />
            </div>
            <div id="setting-voice-context" className="scroll-mt-4">
              <TextField
                label="Context messages"
                value={form.contextMessageCount}
                hint="Recent messages voice hears when it starts. 0 starts fresh."
                onChange={(contextMessageCount) =>
                  unit.setForm((prev) => ({ ...prev, contextMessageCount }))
                }
              />
            </div>
          </div>
        </SettingSubGroup>
      </SettingsSection>
    </div>
  );
}
