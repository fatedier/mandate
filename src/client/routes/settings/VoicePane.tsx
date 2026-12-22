import { useCallback, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Mic,
  MicOff,
  MoreHorizontal,
  PhoneCall,
  PhoneOff,
  Plus,
  Square,
  Trash2,
  Volume2
} from "lucide-react";
import { Section } from "@/components/Section";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { InlineError } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { withParam } from "@/lib/url-params";
import type { VoiceCheckResult } from "@shared/api/settings";
import { errorText } from "@shared/error-text";
import {
  QWEN_LIVE_GATEWAY_MODEL,
  REASONING_EFFORT_OPTIONS,
  providerProxyModeOf,
  type ReasoningEffort
} from "@shared/settings";
import { PROVIDER_PROXY_MODE_OPTIONS } from "./provider-form";
import { ProviderMark } from "./ProviderMark";
import { RemoveBlocked } from "./ProviderModels";
import {
  footerHasSomethingToSay,
  useSaveUnit,
  useSettingsConfig
} from "./settings-config";
import { SecretField, SelectField, TextField } from "./settings-fields";
import { SettingRow } from "./SettingRow";
import { SectionFooterBar, SettingsSection } from "./SettingsSection";
import { StatusChip } from "./SettingsStatus";
import { useVoiceCheck } from "./useVoiceCheck";
import { useVoicePreview } from "./useVoicePreview";
import { useVoiceTestCall } from "./useVoiceTestCall";
import { useVoiceStore } from "@/store/voice";
import {
  DEFAULT_QWEN_VOICE_DELEGATION_MODEL,
  DEFAULT_VOICE_DELEGATION_MODEL,
  VOICE_CUSTOM_OPTION_VALUE,
  VOICE_PROVIDER_CATALOG,
  addableVoiceProviders,
  buildSwitchActiveVoiceProviderPatch,
  buildVoiceCallPreferencesPatch,
  buildVoiceProviderPatch,
  buildVoiceProviderResetPatch,
  configuredVoiceProviders,
  isPresetQwenModel,
  isPresetVoice,
  isVoiceProviderConfigured,
  isVoiceProviderId,
  isVoiceProviderReady,
  openAiVoiceProfileOf,
  qwenModelOptions,
  qwenVoiceProfileOf,
  serializeVoiceProviderForm,
  voiceCallPreferencesFormFromConfig,
  voiceLanguageOptions,
  voicePresetOptions,
  voiceProviderFormFromConfig,
  voiceProviderMeta,
  voiceProviderOf,
  voiceProviderSummary,
  type VoiceDelegationMode,
  type VoiceEndpointMode,
  type VoiceProviderMeta,
  type VoiceProviderType,
  type VoiceQwenRegion
} from "./voice-settings-model";

const OPENAI_VOICE_PRESET_OPTIONS = voicePresetOptions("openai");
const QWEN_VOICE_PRESET_SELECT_OPTIONS = voicePresetOptions("qwen");
const QWEN_MODEL_SELECT_OPTIONS = qwenModelOptions();

/**
 * Settings › Voice: configured voice providers as a list, each opening a
 * dedicated detail page (`?voice=<provider>`), plus shared Call preferences
 * below. Matches Settings › Providers so adding more voice providers scales
 * without crowding the main page.
 */
export function VoicePane() {
  const { config, savePatch, saving } = useSettingsConfig();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const [addOpen, setAddOpen] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<VoiceProviderType | null>(null);
  const [switchError, setSwitchError] = useState<string>("");

  const rawVoiceParam = searchParams.get("voice");
  const selectedProvider: VoiceProviderType | null = isVoiceProviderId(rawVoiceParam) ? rawVoiceParam : null;

  const openProvider = useCallback(
    (provider: VoiceProviderType) => {
      setSwitchError("");
      setSearchParams((prev) => withParam(prev, "voice", provider), { state: location.state });
    },
    [setSearchParams, location.state]
  );

  const backToList = useCallback(() => {
    setSwitchError("");
    setSearchParams((prev) => withParam(prev, "voice", null), { replace: true, state: location.state });
  }, [setSearchParams, location.state]);

  const handleSwitchActive = useCallback(
    async (provider: VoiceProviderType) => {
      if (switchingTo !== null || saving) return;
      setSwitchError("");
      setSwitchingTo(provider);
      try {
        await savePatch(buildSwitchActiveVoiceProviderPatch(provider));
      } catch (err) {
        setSwitchError(errorText(err));
      } finally {
        setSwitchingTo(null);
      }
    },
    [savePatch, saving, switchingTo]
  );

  if (!config) return null;

  if (selectedProvider) {
    return (
      <VoiceProviderPage
        key={selectedProvider}
        provider={selectedProvider}
        switching={switchingTo === selectedProvider}
        switchError={switchError}
        onBack={backToList}
        onActivate={() => void handleSwitchActive(selectedProvider)}
      />
    );
  }

  const activeProvider = voiceProviderOf(config.voice);
  const configured = configuredVoiceProviders(config);
  const addable = addableVoiceProviders(config);
  const metaText =
    addable.length > 0
      ? `${configured.length} configured · ${addable.length} available`
      : undefined;

  const addButton = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={addable.length === 0}
      onClick={() => setAddOpen(true)}
    >
      <Plus className="size-3.5" />
      <span>Add provider</span>
    </Button>
  );

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div id="setting-voice-providers" data-setting-anchor="voice-providers" className="scroll-mt-4">
        <Section title="Voice providers" meta={metaText} trailing={addButton}>
          {configured.map((item) => {
            const isActive = item.id === activeProvider;
            const ready = isVoiceProviderReady(config, item.id);
            const summary = voiceProviderSummary(config, item.id);
            return (
              <VoiceProviderRow
                key={item.id}
                meta={item}
                isActive={isActive}
                ready={ready}
                summary={summary}
                busy={saving || switchingTo !== null}
                switching={switchingTo === item.id}
                onOpen={() => openProvider(item.id)}
                onUse={() => void handleSwitchActive(item.id)}
              />
            );
          })}
        </Section>
        {switchError ? (
          <div className="mt-2">
            <InlineError detail={switchError}>Couldn&apos;t switch active voice provider.</InlineError>
          </div>
        ) : null}
      </div>

      <VoiceCallPreferencesBlock />

      <AddVoiceProviderDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        configuredIds={new Set(configured.map((item) => item.id))}
        onSelect={(provider) => {
          setAddOpen(false);
          openProvider(provider);
        }}
      />
    </div>
  );
}

function VoiceProviderRow({
  meta,
  isActive,
  ready,
  summary,
  busy,
  switching,
  onOpen,
  onUse
}: {
  meta: VoiceProviderMeta;
  isActive: boolean;
  ready: boolean;
  summary: string;
  busy: boolean;
  switching: boolean;
  onOpen: () => void;
  onUse: () => void;
}) {
  return (
    <div
      data-voice-provider-item={meta.id}
      className={cn(
        "flex min-h-13 items-center gap-2 pointer-coarse:gap-2.5 border-t border-border-soft px-3.5 py-2 transition-colors first:border-t-0 hover:bg-sel",
        isActive && "bg-status-review/[0.04]"
      )}
    >
      <button
        type="button"
        data-voice-provider-row={meta.id}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
        onClick={onOpen}
      >
        <ProviderMark letter={meta.mark} size="md" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{meta.name}</span>
            {isActive ? (
              <span
                data-slot="voice-active-badge"
                className="shrink-0 rounded bg-status-review/15 px-1.5 py-0.5 text-2xs font-medium text-status-review"
              >
                Active
              </span>
            ) : null}
          </span>
          <span className="block truncate text-2xs text-faint">{summary}</span>
        </span>
        <StatusChip tone={ready ? "ready" : "idle"} label={ready ? "Ready" : "Not configured"} className="shrink-0" />
      </button>
      {!isActive && ready ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          aria-label={`Use ${meta.name}`}
          onClick={onUse}
        >
          {switching ? "Switching…" : "Use"}
        </Button>
      ) : null}
      <button
        type="button"
        aria-label={`Configure ${meta.name}`}
        className="hit relative flex size-6 shrink-0 items-center justify-center rounded text-chrome transition-colors hover:text-foreground"
        onClick={onOpen}
      >
        <ChevronRight className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

function AddVoiceProviderDialog({
  open,
  onOpenChange,
  configuredIds,
  onSelect
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  configuredIds: ReadonlySet<VoiceProviderType>;
  onSelect: (provider: VoiceProviderType) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]" aria-describedby={undefined}>
        <DialogHeader className="shrink-0 px-6 pt-6 pb-3">
          <DialogTitle>Add voice provider</DialogTitle>
        </DialogHeader>
        <div data-slot="voice-provider-templates" className="min-h-0 scroll-py-1 overflow-y-auto overscroll-contain px-6 pt-1 pb-6">
          <div className="grid gap-3 sm:grid-cols-2">
            {VOICE_PROVIDER_CATALOG.map((item) => {
              const added = configuredIds.has(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={added}
                  data-add-voice-provider={item.id}
                  className={cn(
                    "flex min-h-24 flex-col items-start rounded-md border border-border-soft bg-panel p-4 text-left transition",
                    added
                      ? "cursor-not-allowed opacity-55"
                      : "hover:border-ring hover:bg-sel focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/20"
                  )}
                  onClick={() => onSelect(item.id)}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ProviderMark letter={item.mark} size="sm" />
                      <span className="text-sm font-semibold text-foreground">{item.name}</span>
                    </div>
                    {added ? (
                      <span className="text-2xs font-medium text-muted-foreground">Added</span>
                    ) : null}
                  </div>
                  <div className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    {item.description}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Dedicated detail page for a single voice provider (`?tab=voice&voice=<id>`).
 *  Voice timbre, model, credentials, endpoint, delegation, proxy, and check
 *  live together in one save unit scoped strictly to `profiles[provider]`. */
function VoiceProviderPage({
  provider,
  switching,
  switchError,
  onBack,
  onActivate
}: {
  provider: VoiceProviderType;
  switching: boolean;
  switchError: string;
  onBack: () => void;
  onActivate: () => void;
}) {
  const { config, savePatch, saving } = useSettingsConfig();
  const unit = useSaveUnit({
    derive: (cfg) => voiceProviderFormFromConfig(cfg, provider),
    buildPatch: (form, cfg) => buildVoiceProviderPatch(form, cfg),
    serialize: serializeVoiceProviderForm
  });
  const check = useVoiceCheck(config, provider);
  const personalVoiceActive = useVoiceStore((s) => s.voiceMode);
  const savedProfileForKey = config
    ? provider === "qwen"
      ? qwenVoiceProfileOf(config)
      : openAiVoiceProfileOf(config)
    : null;
  const previewConnectionKey = savedProfileForKey
    ? JSON.stringify([
        config?.voice.language ?? "",
        "region" in savedProfileForKey
          ? [savedProfileForKey.region, savedProfileForKey.workspaceId, savedProfileForKey.baseURL]
          : [savedProfileForKey.endpoint, savedProfileForKey.baseURL, savedProfileForKey.deployment],
        savedProfileForKey.proxy ?? "",
        savedProfileForKey.apiKeyConfigured
      ])
    : "";
  const preview = useVoicePreview(provider, unit.form?.model ?? "", unit.form?.voice ?? "", previewConnectionKey);
  const testCall = useVoiceTestCall(provider, unit.form?.model ?? "", unit.form?.voice ?? "");
  const [customVoiceChoice, setCustomVoiceChoice] = useState<{ savedVoice: string; open: boolean } | null>(null);
  const [customQwenModelChoice, setCustomQwenModelChoice] = useState<{ savedModel: string; open: boolean } | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");

  const form = unit.form;
  if (!form || !config) return null;

  const meta = voiceProviderMeta(provider);
  const isQwen = provider === "qwen";
  const isActive = voiceProviderOf(config.voice) === provider;
  const isConfigured = isVoiceProviderConfigured(config, provider);
  const profile = isQwen ? qwenVoiceProfileOf(config) : openAiVoiceProfileOf(config);
  const savedReady = isVoiceProviderReady(config, provider);
  const baselineForm = voiceProviderFormFromConfig(config, provider);
  const connectionDirty =
    form.apiKey.trim() !== "" ||
    form.clearApiKey ||
    form.proxyMode !== baselineForm.proxyMode ||
    (form.proxyMode === "custom" && (form.proxy.trim() !== baselineForm.proxy.trim() || form.clearProxyAuth)) ||
    (isQwen
      ? form.region !== baselineForm.region ||
        (form.region === "custom"
          ? form.baseURL.trim() !== baselineForm.baseURL.trim()
          : form.workspaceId.trim() !== baselineForm.workspaceId.trim())
      : form.endpointMode !== baselineForm.endpointMode ||
        (form.endpointMode !== "openai" && form.baseURL.trim() !== baselineForm.baseURL.trim()) ||
        (form.endpointMode === "azure" && form.deployment.trim() !== baselineForm.deployment.trim()));
  const canCheck = savedReady && !unit.footer.dirty && !saving && !check.checking;
  const canPreview =
    savedReady &&
    !connectionDirty &&
    !saving &&
    !testCall.active &&
    Boolean(form.voice.trim()) &&
    Boolean(form.model.trim());
  const canStartTestCall =
    savedReady &&
    !connectionDirty &&
    !saving &&
    !personalVoiceActive &&
    Boolean(form.voice.trim()) &&
    Boolean(form.model.trim());
  const canActivate = !isActive && savedReady && !unit.footer.dirty && !saving && !switching;
  const removeBlocked = isActive
    ? "Active voice provider. Switch to another voice provider before removing this one."
    : !isConfigured
      ? "Not saved yet."
      : null;

  const presetVoiceOptions = isQwen ? QWEN_VOICE_PRESET_SELECT_OPTIONS : OPENAI_VOICE_PRESET_OPTIONS;
  const savedVoice = profile.voice;
  const showCustomVoiceInput =
    customVoiceChoice && customVoiceChoice.savedVoice === savedVoice
      ? customVoiceChoice.open
      : !isPresetVoice(savedVoice, provider);
  const voiceSelectValue = showCustomVoiceInput ? VOICE_CUSTOM_OPTION_VALUE : form.voice.trim();

  const savedQwenModel = isQwen ? profile.model : "";
  const showCustomQwenModelInput =
    isQwen &&
    (customQwenModelChoice && customQwenModelChoice.savedModel === savedQwenModel
      ? customQwenModelChoice.open
      : !isPresetQwenModel(savedQwenModel));
  const qwenModelSelectValue = showCustomQwenModelInput ? VOICE_CUSTOM_OPTION_VALUE : form.model.trim();

  const baselineProxyMode = providerProxyModeOf(profile.proxy);
  const baselineProxy = baselineProxyMode === "custom" ? (profile.proxy ?? "").trim() : "";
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
    ) : undefined;

  const qwenRegionDescription =
    form.region === "custom" ? undefined : (
      <>
        Connects to{" "}
        <span className="font-mono">
          wss://{form.workspaceId.trim() || "<workspace>"}.{form.region}.maas.aliyuncs.com/api-ws/v1/live?model={QWEN_LIVE_GATEWAY_MODEL}
        </span>
        .
      </>
    );

  const defaultDelegationModel = isQwen ? DEFAULT_QWEN_VOICE_DELEGATION_MODEL : DEFAULT_VOICE_DELEGATION_MODEL;

  const handleRemoveConfirm = () => {
    if (removing || saving || removeBlocked !== null) return;
    setRemoving(true);
    setRemoveError("");
    void (async () => {
      try {
        await savePatch(buildVoiceProviderResetPatch(provider));
        setRemoveOpen(false);
        onBack();
      } catch (err) {
        setRemoveError(errorText(err));
      } finally {
        setRemoving(false);
      }
    })();
  };

  return (
    <div data-slot="voice-provider-page" data-voice-provider-page={provider} className="flex min-w-0 flex-col gap-4">
      <button
        type="button"
        className="hit relative inline-flex min-h-8 items-center gap-1 self-start text-xs text-chrome transition-colors hover:text-foreground"
        onClick={onBack}
      >
        <ChevronLeft className="size-3.5" aria-hidden />
        Voice
      </button>

      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <ProviderMark letter={meta.mark} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 data-slot="voice-provider-title" className="truncate text-base font-semibold leading-snug">
              {meta.name}
            </h2>
            {isActive ? (
              <span
                data-slot="voice-active-badge"
                className="shrink-0 rounded bg-status-review/15 px-1.5 py-0.5 text-2xs font-medium text-status-review"
              >
                Active
              </span>
            ) : null}
            <StatusChip tone={savedReady ? "ready" : "idle"} label={savedReady ? "Ready" : "Not configured"} />
          </div>
          <p className="truncate text-2xs text-faint">{meta.vendor}</p>
        </div>

        {!isActive ? (
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={!canActivate}
            onClick={onActivate}
          >
            {switching ? "Switching…" : unit.footer.dirty ? "Save to activate" : "Set as active"}
          </Button>
        ) : null}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-chrome hover:text-foreground"
              aria-label="Voice provider actions"
              title="Voice provider actions"
            >
              <MoreHorizontal className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              variant="destructive"
              disabled={saving || removing || removeBlocked !== null}
              onSelect={() => {
                if (!saving && !removing && removeBlocked === null) setRemoveOpen(true);
              }}
            >
              <Trash2 className="h-4 w-4" />
              Remove configuration…
            </DropdownMenuItem>
            {removeBlocked ? <RemoveBlocked>{removeBlocked}</RemoveBlocked> : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {switchError ? (
        <InlineError detail={switchError}>Couldn&apos;t set {meta.name} as the active voice provider.</InlineError>
      ) : null}

      <SettingsSection
        title="Voice & model"
        rows
      >
        {isQwen ? (
          <SettingRow
            anchor="voice-model"
            label="Model"
            description="4.0 supports full-duplex; 3.1 Flash uses server VAD."
            fit="wide"
          >
            <div className="flex flex-col gap-2">
              <SelectField
                ariaLabel="Qwen voice model"
                value={qwenModelSelectValue}
                options={QWEN_MODEL_SELECT_OPTIONS}
                onChange={(next) => {
                  if (next === VOICE_CUSTOM_OPTION_VALUE) {
                    setCustomQwenModelChoice({ savedModel: savedQwenModel, open: true });
                    return;
                  }
                  setCustomQwenModelChoice({ savedModel: savedQwenModel, open: false });
                  unit.setForm((prev) => ({ ...prev, model: next }));
                }}
              />
              {showCustomQwenModelInput ? (
                <TextField
                  ariaLabel="Custom Qwen voice model"
                  value={form.model}
                  mono
                  placeholder="qwen-audio-4.0-realtime-preview"
                  onChange={(model) => unit.setForm((prev) => ({ ...prev, model }))}
                />
              ) : null}
            </div>
          </SettingRow>
        ) : (
          <SettingRow
            anchor="voice-model"
            label="Model"
            description={form.endpointMode === "custom" ? "Include gateway prefix if needed." : undefined}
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
        )}

        <SettingRow
          anchor="voice-voice"
          label="Voice"
          description={isQwen ? "Preset or custom cloned voice ID." : undefined}
          hint={
            preview.error ? (
              <p data-slot="voice-preview-error" className="text-destructive">
                {preview.error}
              </p>
            ) : preview.transcript ? (
              <p data-slot="voice-preview-transcript" className="text-muted-foreground">
                “{preview.transcript}”
              </p>
            ) : !savedReady ? (
              <p>Save credentials first to preview voices.</p>
            ) : undefined
          }
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <SelectField
                  ariaLabel="Voice"
                  value={voiceSelectValue}
                  options={presetVoiceOptions}
                  onChange={(next) => {
                    if (next === VOICE_CUSTOM_OPTION_VALUE) {
                      setCustomVoiceChoice({ savedVoice, open: true });
                      return;
                    }
                    setCustomVoiceChoice({ savedVoice, open: false });
                    unit.setForm((prev) => ({ ...prev, voice: next }));
                  }}
                />
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-slot="voice-preview-button"
                aria-label={preview.playing ? "Stop voice preview" : "Preview voice"}
                disabled={!canPreview && !preview.playing && !preview.loading}
                onClick={() => {
                  if (testCall.active) testCall.stop();
                  preview.toggle();
                }}
              >
                {preview.loading ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" aria-hidden />
                    <span>Loading…</span>
                  </>
                ) : preview.playing ? (
                  <>
                    <Square className="size-3" aria-hidden />
                    <span>Stop</span>
                  </>
                ) : (
                  <>
                    <Volume2 className="size-3.5" aria-hidden />
                    <span>{connectionDirty ? "Save first" : "Preview"}</span>
                  </>
                )}
              </Button>
            </div>
            {showCustomVoiceInput ? (
              <TextField
                ariaLabel="Custom voice name"
                value={form.voice}
                mono
                placeholder={isQwen ? "e.g. yunshu" : "e.g. marin"}
                onChange={(voice) => unit.setForm((prev) => ({ ...prev, voice }))}
              />
            ) : null}
          </div>
        </SettingRow>
      </SettingsSection>

      <SettingsSection
        title="Connection"
        rows
      >
        {isQwen ? (
          <>
            <SettingRow
              anchor="voice-endpoint"
              label="Region"
              description={qwenRegionDescription}
              fit="auto"
            >
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                aria-label="Qwen region"
                value={form.region}
                onValueChange={(value) => {
                  if (!value) return;
                  const region = value as VoiceQwenRegion;
                  unit.setForm((prev) => ({ ...prev, region }));
                }}
              >
                <ToggleGroupItem value="cn-beijing" aria-label="Beijing region">
                  Beijing
                </ToggleGroupItem>
                <ToggleGroupItem value="ap-southeast-1" aria-label="Singapore region">
                  Singapore
                </ToggleGroupItem>
                <ToggleGroupItem value="custom" aria-label="Custom Qwen URL">
                  Custom URL
                </ToggleGroupItem>
              </ToggleGroup>
            </SettingRow>

            {form.region !== "custom" ? (
              <SettingRow
                anchor="voice-workspace-id"
                label="Workspace ID"
                description="Model Studio workspace ID."
                fit="wide"
              >
                <TextField
                  ariaLabel="Qwen workspace ID"
                  value={form.workspaceId}
                  mono
                  placeholder="ws-xxxxxxxxx"
                  onChange={(workspaceId) => unit.setForm((prev) => ({ ...prev, workspaceId }))}
                />
              </SettingRow>
            ) : (
              <SettingRow
                anchor="voice-base-url"
                label="WebSocket URL"
                stacked
              >
                <TextField
                  ariaLabel="Voice WebSocket URL"
                  value={form.baseURL}
                  mono
                  placeholder={`wss://gateway.example.com/api-ws/v1/live?model=${QWEN_LIVE_GATEWAY_MODEL}`}
                  onChange={(baseURL) => unit.setForm((prev) => ({ ...prev, baseURL }))}
                />
              </SettingRow>
            )}
          </>
        ) : (
          <>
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
                description="Blank uses the model ID."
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
          </>
        )}

        <SettingRow
          anchor="voice-delegation-mode"
          label="Delegation"
          description={
            form.delegationMode === "responses"
              ? "Server-side Responses API; Mandate tools still run locally."
              : "Uses Mandate's Voice assistant route locally."
          }
          hint={
            isQwen && form.delegationMode === "client" && !form.model.trim().toLowerCase().includes("3.1") ? (
              <p data-slot="qwen-delegation-hint">
                For <span className="font-mono">4.0 preview</span>, use{" "}
                <span className="font-medium text-foreground">Server (Responses)</span> so tool results are spoken automatically.
              </p>
            ) : undefined
          }
          fit="auto"
        >
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label="Voice delegation mode"
            value={form.delegationMode}
            onValueChange={(value) => {
              if (!value) return;
              const delegationMode = value as VoiceDelegationMode;
              unit.setForm((prev) => ({
                ...prev,
                delegationMode,
                delegationModel:
                  delegationMode === "responses" && !prev.delegationModel.trim()
                    ? defaultDelegationModel
                    : prev.delegationModel
              }));
            }}
          >
            <ToggleGroupItem value="client" aria-label="Client delegation">
              Client (Mandate)
            </ToggleGroupItem>
            <ToggleGroupItem value="responses" aria-label="Server Responses delegation">
              Server (Responses)
            </ToggleGroupItem>
          </ToggleGroup>
        </SettingRow>

        {form.delegationMode === "responses" ? (
          <>
            <SettingRow
              anchor="voice-delegation-model"
              label="Delegation model"
              fit="wide"
            >
              <TextField
                ariaLabel="Delegation model"
                value={form.delegationModel}
                mono
                placeholder={defaultDelegationModel}
                onChange={(delegationModel) => unit.setForm((prev) => ({ ...prev, delegationModel }))}
              />
            </SettingRow>

            {!isQwen ? (
              <SettingRow
                anchor="voice-delegation-reasoning"
                label="Delegation reasoning"
                fit="wide"
              >
                <SelectField
                  ariaLabel="Delegation reasoning effort"
                  value={form.delegationReasoningEffort}
                  options={REASONING_EFFORT_OPTIONS}
                  onChange={(value) =>
                    unit.setForm((prev) => ({ ...prev, delegationReasoningEffort: value as ReasoningEffort }))
                  }
                />
              </SettingRow>
            ) : null}

            <SettingRow
              anchor="voice-delegation-web-search"
              label="Built-in web search"
              description="Enable provider web search during delegation."
              fit="auto"
            >
              <Switch
                aria-label="Built-in web search"
                checked={form.delegationWebSearch}
                onCheckedChange={(delegationWebSearch) =>
                  unit.setForm((prev) => ({ ...prev, delegationWebSearch }))
                }
              />
            </SettingRow>
          </>
        ) : null}

        <SettingRow
          anchor="voice-api-key"
          label="API key"
          description={
            isQwen ? (
              "DashScope API key."
            ) : form.endpointMode === "azure" ? (
              <>
                Sent as the Azure <span className="font-mono">api-key</span> header.
              </>
            ) : undefined
          }
          fit="wide"
        >
          <SecretField
            configured={profile.apiKeyConfigured}
            value={form.apiKey}
            clear={form.clearApiKey}
            onValueChange={(apiKey) => unit.setForm((prev) => ({ ...prev, apiKey }))}
            onClearChange={(clearApiKey) => unit.setForm((prev) => ({ ...prev, clearApiKey }))}
          />
        </SettingRow>

        <SettingRow
          anchor="voice-proxy"
          label="Proxy"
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
            description="http://, https://, socks5://, or socks5h:// (optional user:pass@)."
            fit="wide"
            hint={
              showProxyAuthHint ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {form.clearProxyAuth
                      ? "Saved proxy credentials will be removed on save."
                      : "Saved credentials kept; include user:pass@ to replace."}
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
          description="Tests the WebSocket handshake (no mic)."
          fit="auto"
        >
          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
            {check.result && !unit.footer.dirty ? <VoiceCheckStatus result={check.result} /> : null}
            <Button type="button" size="xs" variant="outline" disabled={!canCheck} onClick={check.run}>
              {check.checking ? "Checking…" : unit.footer.dirty ? "Save to check" : "Check connection"}
            </Button>
          </div>
        </SettingRow>

        <SettingRow
          anchor="voice-test-call"
          label="Test call"
          description="Temporary 60s mic test — not saved to chat history."
          fit="auto"
          hint={
            testCall.active ? (
              <div
                data-slot="voice-test-call-panel"
                className="flex flex-col gap-1.5 rounded-md border border-border-soft bg-background/60 px-3 py-2 text-xs"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        testCall.phase === "speaking"
                          ? "bg-status-review"
                          : testCall.phase === "listening"
                            ? "bg-live"
                            : "bg-chrome animate-pulse"
                      )}
                      aria-hidden
                    />
                    {testCall.phase === "requesting-mic"
                      ? "Requesting microphone…"
                      : testCall.phase === "connecting"
                        ? "Connecting…"
                        : testCall.phase === "speaking"
                          ? "Speaking"
                          : testCall.muted
                            ? "Muted"
                            : "Listening"}
                  </span>
                  <div className="flex items-center gap-1.5 text-2xs text-faint">
                    <span>Mic</span>
                    <div className="h-1.5 w-14 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-live transition-[width] duration-75"
                        style={{ width: `${Math.round(testCall.micLevel * 100)}%` }}
                      />
                    </div>
                  </div>
                </div>
                {testCall.userText ? (
                  <p data-slot="voice-test-call-user" className="truncate text-muted-foreground">
                    You: {testCall.userText}
                  </p>
                ) : null}
                {testCall.assistantText ? (
                  <p data-slot="voice-test-call-assistant" className="text-foreground">
                    {meta.name}: {testCall.assistantText}
                  </p>
                ) : !testCall.userText && (testCall.phase === "listening" || testCall.phase === "speaking") ? (
                  <p className="text-faint">Say hello to test voice timbre, latency, and interruption.</p>
                ) : null}
              </div>
            ) : testCall.error ? (
              <p data-slot="voice-test-call-error" className="text-destructive">
                {testCall.error}
              </p>
            ) : testCall.notice ? (
              <p data-slot="voice-test-call-notice" className="text-muted-foreground">
                {testCall.notice}
              </p>
            ) : personalVoiceActive ? (
              <p data-slot="voice-test-call-blocked" className="text-muted-foreground">
                End your active Personal Agent voice call before starting a test call.
              </p>
            ) : undefined
          }
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            {testCall.active ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={testCall.muted ? "Unmute test microphone" : "Mute test microphone"}
                  onClick={testCall.toggleMute}
                >
                  {testCall.muted ? <MicOff className="size-3.5" aria-hidden /> : <Mic className="size-3.5" aria-hidden />}
                  <span>{testCall.muted ? "Unmute" : "Mute"}</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  aria-label="End test call"
                  onClick={testCall.stop}
                >
                  <PhoneOff className="size-3.5" aria-hidden />
                  <span>End test</span>
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-slot="voice-test-call-button"
                disabled={!canStartTestCall}
                onClick={() => {
                  preview.stop();
                  testCall.start();
                }}
              >
                <PhoneCall className="size-3.5" aria-hidden />
                <span>{connectionDirty ? "Save first" : "Start test call"}</span>
              </Button>
            )}
          </div>
        </SettingRow>
      </SettingsSection>

      {footerHasSomethingToSay(unit.footer) ? (
        <div
          data-slot="voice-save-bar"
          className={cn(
            "sticky bottom-0 z-10 overflow-hidden rounded-lg border bg-panel",
            unit.footer.dirty ? "border-status-review/45" : "border-border-soft"
          )}
        >
          <SectionFooterBar footer={unit.footer} />
        </div>
      ) : null}

      <Dialog
        open={removeOpen}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setRemoveOpen(false);
            setRemoveError("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Remove {meta.name} configuration</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            Clear saved credentials and settings for{" "}
            <span className="font-semibold text-foreground">{meta.name}</span>? You can add it back anytime.
          </DialogDescription>
          {removeError ? <InlineError detail={removeError}>Couldn&apos;t remove configuration.</InlineError> : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={removing}
              onClick={() => setRemoveOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={removing || saving || removeBlocked !== null}
              onClick={handleRemoveConfirm}
            >
              {removing ? "Removing…" : "Remove"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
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

function VoiceCallPreferencesBlock() {
  const unit = useSaveUnit({
    derive: voiceCallPreferencesFormFromConfig,
    buildPatch: buildVoiceCallPreferencesPatch
  });
  const form = unit.form;
  if (!form) return null;

  return (
    <SettingsSection
      title="Call preferences"
      rows
      footer={unit.footer}
    >
      <SettingRow
        anchor="voice-language"
        label="Language"
      >
        <SelectField
          ariaLabel="Voice language"
          value={form.language}
          options={voiceLanguageOptions(form.language)}
          onChange={(language) => unit.setForm((prev) => ({ ...prev, language }))}
        />
      </SettingRow>
      <SettingRow
        anchor="voice-max"
        label="Max session length"
        description="0 = no limit."
      >
        <TextField
          ariaLabel="Max session length"
          value={form.maxSessionMinutes}
          suffix="min"
          onChange={(maxSessionMinutes) => unit.setForm((prev) => ({ ...prev, maxSessionMinutes }))}
        />
      </SettingRow>
    </SettingsSection>
  );
}
