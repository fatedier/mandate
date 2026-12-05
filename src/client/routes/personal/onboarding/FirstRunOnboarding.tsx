import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { api } from "@/lib/api-paths";
import { cn } from "@/lib/utils";
import {
  loginCodex,
  probeProviderModels,
  readJson,
  saveSettingsConfig
} from "@/routes/settings/settings-api";
import { providerTypeLabel } from "@/routes/settings/provider-display";
import {
  blankQuickModelForm,
  buildQuickModelPayload,
  defaultProviderName,
  quickModelFormFromConfig,
  validateProviderName,
  validateQuickModelForm
} from "@/routes/projects/setup/quick-model";
import { writeSetupSessionActive } from "@/routes/projects/setup/session-storage";
import type { QuickModelForm, SaveTarget } from "@/routes/projects/setup/types";
import { PaneHeaderTitle } from "@/shell/pane-header-slots";
import type { ProviderModelCatalogItem, SetupStatusResponse } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import {
  PROVIDER_BASE_URL_DEFAULTS,
  type ProviderType,
  type SettingsConfigResponse
} from "@shared/settings";
import { ConnectModelStep } from "./ConnectModelStep";
import { NameAgentStep, type NameAgentDraft } from "./NameAgentStep";
import { TmuxBanner } from "./TmuxBanner";

export type OnboardingStep = 1 | 2;

export interface OnboardingActionError {
  text: string;
  detail?: string;
  field?: "apiKey";
}

export interface OnboardingProbeWarning {
  text: string;
  detail?: string;
}

const ONBOARDING_MODEL_PREFERENCES: Partial<Record<ProviderType, readonly ((id: string) => boolean)[]>> = {
  anthropic: [
    (id) => id === "claude-sonnet-4-5" || id.startsWith("claude-sonnet-4-5-"),
    (id) => id.startsWith("claude-sonnet-"),
    (id) => id.startsWith("claude-opus-")
  ],
  openai: [
    (id) => id === "gpt-5",
    (id) => id === "gpt-4.1",
    (id) => id === "gpt-4o",
    (id) => id.startsWith("gpt-5") && !id.includes("mini") && !id.includes("nano"),
    (id) => id.startsWith("gpt-4.1") && !id.includes("mini") && !id.includes("nano")
  ],
  google: [
    (id) => id === "gemini-2.5-pro" || id.startsWith("gemini-2.5-pro-"),
    (id) => id === "gemini-2.5-flash" || id.startsWith("gemini-2.5-flash-"),
    (id) => id.startsWith("gemini-2.5-")
  ],
  kilo: [
    (id) => id === "kilo-auto/balanced"
  ]
};

/** Picks a capable default model from a live provider catalog for first-run
 *  onboarding so new installs don't start on a small-tier fallback model. */
function pickPreferredOnboardingModel(
  providerType: ProviderType,
  models: readonly ProviderModelCatalogItem[]
): string {
  const matchers = ONBOARDING_MODEL_PREFERENCES[providerType] ?? [];
  for (const matches of matchers) {
    const found = models.find((item) => matches(item.id));
    if (found) return found.id;
  }
  return models[0]?.id ?? "";
}

export function FirstRunOnboarding({
  status,
  statusLoading,
  statusError,
  onReloadStatus,
  agentNamed,
  voiceConfigured,
  hasProjects,
  onProjectCreated,
  needsModel,
  firstRunSession,
  onSessionChange
}: {
  status: SetupStatusResponse | null;
  statusLoading: boolean;
  statusError: string | null;
  onReloadStatus: () => Promise<SetupStatusResponse | null>;
  agentNamed: boolean;
  voiceConfigured: boolean;
  hasProjects: boolean;
  onProjectCreated?: () => void;
  needsModel: boolean;
  firstRunSession: boolean;
  onSessionChange: (active: boolean) => void;
}) {
  const [step, setStep] = useState<OnboardingStep>(() => (needsModel ? 1 : 2));
  const [enteredModelStep, setEnteredModelStep] = useState<boolean>(needsModel);
  const [config, setConfig] = useState<SettingsConfigResponse | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  const [form, setForm] = useState<QuickModelForm>(() => blankQuickModelForm("anthropic"));
  const [nameDraft, setNameDraft] = useState<NameAgentDraft>({
    name: "",
    projectOpen: false,
    projectName: "",
    workingDir: "",
    projectCreated: false
  });
  const [authenticatedCodexProvider, setAuthenticatedCodexProvider] = useState("");
  const [fetchedModels, setFetchedModels] = useState<ProviderModelCatalogItem[] | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [manualModelMode, setManualModelMode] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState<SaveTarget>("");
  const [notice, setNotice] = useState("");
  const [probeWarning, setProbeWarning] = useState<OnboardingProbeWarning | null>(null);
  const [actionError, setActionError] = useState<OnboardingActionError | null>(null);

  const probeSeq = useRef(0);
  const configSeq = useRef(0);

  // If setup status resolves after initial mount and reveals models are not
  // configured on a fresh install, jump directly into Step 1.
  if (needsModel && !enteredModelStep) {
    setEnteredModelStep(true);
    setStep(1);
  }

  const loadConfig = useCallback(async () => {
    const seq = ++configSeq.current;
    setConfigLoading(true);
    setConfigError(null);
    try {
      const res = await fetch(api.settingsConfig);
      const payload = await readJson<SettingsConfigResponse>(res);
      if (seq !== configSeq.current) return;
      setConfigError(null);
      setConfig(payload);
      setForm(quickModelFormFromConfig(payload));
    } catch (err) {
      if (seq === configSeq.current) setConfigError(errorText(err));
    } finally {
      if (seq === configSeq.current) setConfigLoading(false);
    }
  }, []);

  const activeStep: OnboardingStep = agentNamed && needsModel ? 1 : step;

  useEffect(() => {
    if (activeStep !== 1 || config !== null) return;
    const seq = ++configSeq.current;
    void fetch(api.settingsConfig)
      .then((res) => readJson<SettingsConfigResponse>(res))
      .then(
        (payload) => {
          if (seq !== configSeq.current) return;
          setConfigError(null);
          setConfig(payload);
          setForm(quickModelFormFromConfig(payload));
        },
        (err: unknown) => {
          if (seq === configSeq.current) setConfigError(errorText(err));
        }
      )
      .finally(() => {
        if (seq === configSeq.current) setConfigLoading(false);
      });
  }, [activeStep, config]);

  const invalidateProbe = () => {
    probeSeq.current += 1;
    setFetchingModels(false);
    setFetchedModels(null);
    setManualModelMode(false);
    setPickerOpen(false);
    setNotice("");
    setProbeWarning(null);
  };

  const updateForm = (updater: QuickModelForm | ((current: QuickModelForm) => QuickModelForm)) => {
    const next = typeof updater === "function" ? updater(form) : updater;
    const connectionChanged =
      next.providerType !== form.providerType
      || next.providerName !== form.providerName
      || next.baseURL !== form.baseURL
      || next.apiKey !== form.apiKey
      || next.organizationId !== form.organizationId;
    if (connectionChanged) {
      invalidateProbe();
      setActionError(null);
      // Drop a model picked from the previous connection's fetched catalog so
      // it cannot be saved silently against the new endpoint/credentials.
      const fromCatalog = Boolean(
        fetchedModels && fetchedModels.some((item) => item.id === next.model)
      );
      setForm(fromCatalog ? { ...next, model: "" } : next);
      return;
    }
    setForm(next);
  };

  const handleSelectProvider = (nextType: ProviderType) => {
    invalidateProbe();
    setActionError(null);

    setForm((current) => {
      const prevDefault = defaultProviderName(current.providerType);
      const keepCustomAlias = Boolean(current.providerName.trim() && current.providerName.trim() !== prevDefault);
      const providerName = keepCustomAlias ? current.providerName : defaultProviderName(nextType);
      const saved = config?.models.providers[providerName];
      const savedSameType = saved?.type === nextType ? saved : undefined;
      return {
        providerName,
        providerType: nextType,
        model: "",
        baseURL: nextType === "codex" ? "" : (savedSameType?.baseURL || PROVIDER_BASE_URL_DEFAULTS[nextType].baseURL),
        organizationId: nextType === "kilo" ? (savedSameType?.organizationId ?? "") : "",
        apiKey: ""
      };
    });
  };

  const applyFetchedModels = (models: ProviderModelCatalogItem[], providerType: ProviderType, successNotice: string) => {
    setFetchedModels(models);
    setManualModelMode(false);
    setProbeWarning(null);
    setActionError(null);
    setNotice(successNotice);
    setForm((current) => {
      const planModels = providerType === "codex" ? models.map((m) => m.id) : current.planModels;
      const currentOk = Boolean(current.model.trim() && models.some((m) => m.id === current.model.trim()));
      if (currentOk) return { ...current, ...(planModels ? { planModels } : {}) };
      const preferred = pickPreferredOnboardingModel(providerType, models);
      return { ...current, model: preferred, ...(planModels ? { planModels } : {}) };
    });
    setPickerOpen(true);
  };

  const handleFetchModels = async () => {
    const providerName = form.providerName.trim();
    const saved = config?.models.providers[providerName];
    const savedKeyConfigured = Boolean(saved && saved.type === form.providerType && saved.apiKeyConfigured);
    if (form.providerType === "openai-compatible" && !form.baseURL.trim()) {
      setActionError({ text: "Base URL is required." });
      return;
    }
    if (form.providerType !== "codex" && !savedKeyConfigured && !form.apiKey.trim()) {
      setActionError({ text: "API key is required.", field: "apiKey" });
      return;
    }

    const seq = ++probeSeq.current;
    setFetchingModels(true);
    setActionError(null);
    setProbeWarning(null);
    setNotice("");
    setPickerOpen(false);
    try {
      const result = await probeProviderModels({
        type: form.providerType,
        ...(providerName ? { providerName } : {}),
        ...(form.providerType !== "codex" ? { baseURL: form.baseURL.trim() } : {}),
        ...(form.providerType !== "codex" && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(form.providerType === "kilo" ? { organizationId: form.organizationId.trim() } : {})
      });
      if (seq !== probeSeq.current) return;

      if ((result.source === "live" || result.source === "plan") && result.models.length > 0) {
        const label = providerTypeLabel(form.providerType);
        const count = result.models.length;
        applyFetchedModels(
          result.models,
          form.providerType,
          `Connected — loaded ${count} ${count === 1 ? "model" : "models"} from ${label}.`
        );
        return;
      }

      const httpCode = result.failure?.httpStatus;
      if (httpCode === 401 || httpCode === 403) {
        setFetchedModels(null);
        setManualModelMode(false);
        setActionError({
          text: form.providerType === "codex"
            ? "ChatGPT sign-in expired — sign in again."
            : "Authentication failed — check your API key.",
          ...(result.failure?.message ? { detail: result.failure.message } : {}),
          ...(form.providerType === "codex" ? {} : { field: "apiKey" as const })
        });
        return;
      }

      setFetchedModels([]);
      setManualModelMode(true);
      setProbeWarning({
        text: "Couldn't fetch models from this endpoint. Enter a model ID manually below.",
        ...(result.failure?.message ? { detail: result.failure.message } : {})
      });
    } catch (err) {
      if (seq !== probeSeq.current) return;
      setActionError({ text: "Couldn't fetch models.", detail: errorText(err) });
    } finally {
      if (seq === probeSeq.current) setFetchingModels(false);
    }
  };

  const handleSignInCodex = async () => {
    const providerName = form.providerName.trim() || defaultProviderName("codex");
    const nameError = validateProviderName(providerName);
    if (nameError) {
      setActionError({ text: nameError });
      return;
    }

    onSessionChange(true);
    writeSetupSessionActive(true);
    setSaving("codex");
    setActionError(null);
    setProbeWarning(null);
    setNotice("");
    const nextForm: QuickModelForm = { ...form, providerName, providerType: "codex" };
    setForm(nextForm);
    try {
      let planModels = await loginCodex(providerName, () => setNotice("Browser sign-in opened."));
      setAuthenticatedCodexProvider(providerName);
      if (planModels.length === 0) {
        const probed = await probeProviderModels({ type: "codex", providerName }).catch(() => null);
        if (probed && probed.models.length > 0) {
          planModels = probed.models.map((m) => m.id);
        }
      }
      await onReloadStatus();
      const catalog: ProviderModelCatalogItem[] = planModels.map((id) => ({
        id,
        input: ["text", "image"],
        supportsReasoning: true
      }));
      setForm((current) => ({
        ...current,
        providerName,
        providerType: "codex",
        planModels,
        model: current.model.trim() || planModels[0] || ""
      }));
      if (catalog.length > 0) {
        applyFetchedModels(
          catalog,
          "codex",
          `Signed in with ChatGPT — loaded ${catalog.length} ${catalog.length === 1 ? "model" : "models"} from your plan.`
        );
      } else {
        setNotice("Signed in with ChatGPT.");
      }
    } catch (err) {
      setNotice("");
      setActionError({ text: "ChatGPT sign-in didn't finish.", detail: errorText(err) });
    } finally {
      setSaving("");
    }
  };

  const handleSaveModel = async () => {
    if (!config) return;
    const providerName = form.providerName.trim();
    const saved = config.models.providers[providerName];
    const savedKeyConfigured = Boolean(saved && saved.type === form.providerType && saved.apiKeyConfigured);
    const validationError = validateQuickModelForm(form, { apiKeyConfigured: savedKeyConfigured });
    if (validationError) {
      setActionError({ text: validationError });
      return;
    }

    setSaving("models");
    setActionError(null);
    try {
      const selectedCatalog = fetchedModels?.find((m) => m.id === form.model.trim());
      const nextConfig = await saveSettingsConfig(buildQuickModelPayload(config, form, selectedCatalog));
      setConfig(nextConfig);
      setForm(quickModelFormFromConfig(nextConfig, providerName));
      setPickerOpen(false);
      await onReloadStatus();
      if (agentNamed) {
        onSessionChange(false);
        writeSetupSessionActive(false);
      } else {
        setStep(2);
      }
    } catch (err) {
      setActionError({ text: "Couldn't save the provider.", detail: errorText(err) });
    } finally {
      setSaving("");
    }
  };

  const showTwoSteps = enteredModelStep && !agentNamed;
  const modelsReady = Boolean(status?.models.ready);
  const missingTmux = Boolean(status && !status.terminal.ready);

  // Initial status fetch failed during an active setup session before status ever loaded.
  if (!status && statusError && firstRunSession) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <PaneHeaderTitle>
          <h1 className="truncate text-sm font-semibold text-foreground">Welcome to Mandate</h1>
        </PaneHeaderTitle>
        <div className="mx-auto flex w-full max-w-[35rem] flex-col gap-4 px-4 py-8">
          <InlineError detail={statusError} onRetry={() => void onReloadStatus()}>
            Couldn't check your setup.
          </InlineError>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <PaneHeaderTitle>
        <h1 className="truncate text-sm font-semibold text-foreground">Welcome to Mandate</h1>
      </PaneHeaderTitle>

      <div className="mx-auto flex w-full max-w-[35rem] flex-col gap-4 px-4 py-7 pb-12">
        {showTwoSteps ? (
          <nav aria-label="Setup steps" className="flex items-center gap-2 text-xs text-faint">
            <button
              type="button"
              onClick={() => { setStep(1); setPickerOpen(false); }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 transition-colors pointer-coarse:min-h-11",
                activeStep === 1
                  ? "border-border-soft bg-panel font-medium text-foreground"
                  : modelsReady
                    ? "border-transparent text-muted-foreground hover:bg-sel"
                    : "border-transparent text-faint"
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "flex size-[18px] items-center justify-center rounded-full text-[10.5px] font-semibold",
                  activeStep === 1
                    ? "bg-primary text-primary-foreground"
                    : modelsReady
                      ? "bg-phase-done/15 text-phase-done"
                      : "border border-border"
                )}
              >
                {activeStep !== 1 && modelsReady ? <Check className="size-3" /> : "1"}
              </span>
              <span>Connect a model</span>
            </button>
            <span aria-hidden className="text-border">→</span>
            <button
              type="button"
              disabled={!modelsReady && activeStep === 1}
              onClick={() => { if (modelsReady) setStep(2); }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 transition-colors pointer-coarse:min-h-11 disabled:cursor-default",
                activeStep === 2
                  ? "border-border-soft bg-panel font-medium text-foreground"
                  : "border-transparent text-faint enabled:hover:bg-sel"
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "flex size-[18px] items-center justify-center rounded-full text-[10.5px] font-semibold",
                  activeStep === 2 ? "bg-primary text-primary-foreground" : "border border-border"
                )}
              >
                2
              </span>
              <span>Personal agent</span>
            </button>
          </nav>
        ) : null}

        {statusError ? (
          <InlineError detail={statusError} onRetry={() => void onReloadStatus()}>
            Couldn't refresh the setup check. Showing the last result.
          </InlineError>
        ) : null}

        {missingTmux ? (
          <TmuxBanner checking={statusLoading} onRecheck={() => void onReloadStatus()} />
        ) : null}

        {activeStep === 1 ? (
          !config ? (
            configError ? (
              <InlineError detail={configError} onRetry={() => void loadConfig()}>
                Couldn't load your settings.
              </InlineError>
            ) : (
              <LoadingLine>{configLoading ? "Loading settings…" : "Checking setup…"}</LoadingLine>
            )
          ) : (
            <ConnectModelStep
              config={config}
              form={form}
              setForm={updateForm}
              onSelectProvider={handleSelectProvider}
              fetchedModels={fetchedModels}
              fetchingModels={fetchingModels}
              manualModelMode={manualModelMode}
              setManualModelMode={setManualModelMode}
              pickerOpen={pickerOpen}
              setPickerOpen={setPickerOpen}
              onFetchModels={() => void handleFetchModels()}
              onSignInCodex={() => void handleSignInCodex()}
              onSave={() => void handleSaveModel()}
              authenticatedCodexProvider={authenticatedCodexProvider}
              saving={saving}
              notice={notice}
              probeWarning={probeWarning}
              actionError={actionError}
              continueLabel={agentNamed ? "Save" : "Save & continue"}
            />
          )
        ) : (
          <NameAgentStep
            voiceConfigured={voiceConfigured}
            hasProjects={hasProjects}
            tmuxReady={!missingTmux}
            draft={nameDraft}
            setDraft={setNameDraft}
            onBack={showTwoSteps ? () => setStep(1) : undefined}
            onProjectCreated={onProjectCreated}
            onCompleted={() => {
              if (status && !status.models.ready) {
                void onReloadStatus();
              } else {
                onSessionChange(false);
                writeSetupSessionActive(false);
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
