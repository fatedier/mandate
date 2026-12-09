import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { api } from "@/lib/api-paths";
import { PageShownContext } from "@/lib/page-shown";
import { cn } from "@/lib/utils";
import {
  createProvider,
  probeProviderModels,
  readJson,
  saveSettingsConfig,
  updateProvider
} from "@/routes/settings/settings-api";
import { useCodexLoginFlow, type CodexLoginMode } from "@/routes/settings/codex-login-flow";
import { providerTypeLabel } from "@/routes/settings/provider-display";
import { validateProviderProxyInput } from "@/routes/settings/provider-form";
import {
  blankQuickModelForm,
  buildCreateQuickProviderRequest,
  buildDefaultModelPatch,
  buildQuickAcpConfig,
  buildUpdateQuickProviderRequest,
  categoryForProviderType,
  defaultDisplayName,
  quickModelFormFromConfig,
  resolveQuickProviderProxy,
  validateDisplayName,
  validateQuickModelForm
} from "@/routes/projects/setup/quick-model";
import { writeSetupSessionActive } from "@/routes/projects/setup/session-storage";
import type { QuickModelForm, SaveTarget, SetupProviderCategory } from "@/routes/projects/setup/types";
import { PaneHeaderTitle } from "@/shell/pane-header-slots";
import type { ProviderModelCatalogItem, SetupStatusResponse } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import {
  isValidAcpAppDataDir,
  isValidCodexIdentifier,
  PROVIDER_PROXY_DIRECT,
  providerProxyModeOf,
  type AcpPreset,
  type ProviderType,
  type SettingsConfigPayload,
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

const ACP_MODEL_PREFERENCES: Partial<Record<AcpPreset, readonly ((id: string) => boolean)[]>> = {
  codex: [
    (id) => id === "gpt-5.4",
    (id) => id === "gpt-5",
    (id) => id.startsWith("gpt-5") && !id.includes("mini") && !id.includes("nano")
  ],
  agy: [
    (id) => id === "gemini-2.5-pro" || id.startsWith("gemini-2.5-pro-"),
    (id) => id === "gemini-2.5-flash" || id.startsWith("gemini-2.5-flash-"),
    (id) => id.startsWith("gemini-2.5-"),
    (id) => id.startsWith("gemini-")
  ],
  grok: [
    (id) => id === "grok-4" || id.startsWith("grok-4-"),
    (id) => id === "grok-3" || id.startsWith("grok-3-")
  ],
  droid: [
    (id) => id === "claude-sonnet-4-5" || id.startsWith("claude-sonnet-4-5-"),
    (id) => id.startsWith("claude-sonnet-"),
    (id) => id.startsWith("claude-opus-")
  ]
};

/** Picks a capable default model from a live provider catalog for first-run
 *  onboarding so new installs don't start on a small-tier fallback model. */
function pickPreferredOnboardingModel(
  providerType: ProviderType,
  models: readonly ProviderModelCatalogItem[],
  acpPreset?: AcpPreset
): string {
  const matchers = providerType === "acp"
    ? (acpPreset ? ACP_MODEL_PREFERENCES[acpPreset] ?? [] : [])
    : (ONBOARDING_MODEL_PREFERENCES[providerType] ?? []);
  for (const matches of matchers) {
    const found = models.find((item) => matches(item.id));
    if (found) return found.id;
  }
  return models[0]?.id ?? "";
}

function findSavedProviderId(
  config: SettingsConfigPayload | null,
  nextType: ProviderType,
  nextAcpPreset?: AcpPreset
): string | null {
  if (!config) return null;
  for (const [id, provider] of Object.entries(config.models.providers)) {
    if (provider.type !== nextType) continue;
    if (nextType === "acp" && nextAcpPreset && (provider.acp?.preset ?? "custom") !== nextAcpPreset) {
      continue;
    }
    return id;
  }
  return null;
}

function findSavedProviderIdForCategory(
  config: SettingsConfigPayload | null,
  category: SetupProviderCategory
): string | null {
  if (!config) return null;
  for (const [id, provider] of Object.entries(config.models.providers)) {
    if (categoryForProviderType(provider.type) === category) return id;
  }
  return null;
}

function sameConnectionSettings(a: QuickModelForm, b: QuickModelForm): boolean {
  return (
    a.providerType === b.providerType
    && a.providerId === b.providerId
    && a.baseURL === b.baseURL
    && a.organizationId === b.organizationId
    && a.proxyMode === b.proxyMode
    && (a.proxyMode === "custom" ? a.proxy : "") === (b.proxyMode === "custom" ? b.proxy : "")
    && (a.proxyMode === "custom" ? a.clearProxyAuth : false) === (b.proxyMode === "custom" ? b.clearProxyAuth : false)
    && a.acpPreset === b.acpPreset
    && a.acpCommand === b.acpCommand
    && a.acpArgs === b.acpArgs
    && a.acpAppDataDir === b.acpAppDataDir
    && a.acpModelProvider === b.acpModelProvider
    && a.acpEnv === b.acpEnv
  );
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
  const [prevNeedsModel, setPrevNeedsModel] = useState<boolean>(needsModel);
  const [config, setConfig] = useState<SettingsConfigPayload | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configRetry, setConfigRetry] = useState(0);
  const pageShown = useContext(PageShownContext);
  const formTouchedRef = useRef(false);
  const loadedConfigRef = useRef<SettingsConfigPayload | null>(null);
  const configFetchSeq = useRef(0);

  const [form, setForm] = useState<QuickModelForm>(() => blankQuickModelForm("anthropic"));
  const [nameDraft, setNameDraft] = useState<NameAgentDraft>({
    name: "",
    projectOpen: false,
    projectName: "",
    workingDir: "",
    projectCreated: false
  });
  const [authenticatedCodexProviders, setAuthenticatedCodexProviders] = useState<ReadonlySet<string>>(() => new Set());
  const codexFlow = useCodexLoginFlow();
  const [fetchedModels, setFetchedModels] = useState<ProviderModelCatalogItem[] | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [manualModelMode, setManualModelMode] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState<SaveTarget>("");
  const [notice, setNotice] = useState("");
  const [probeWarning, setProbeWarning] = useState<OnboardingProbeWarning | null>(null);
  const [actionError, setActionError] = useState<OnboardingActionError | null>(null);

  const probeSeq = useRef(0);
  const formRef = useRef(form);
  useEffect(() => {
    formRef.current = form;
  }, [form]);

  // If setup status resolves after initial mount and reveals models are not
  // configured on a fresh install, jump directly into Step 1.
  if (needsModel && !enteredModelStep) {
    setEnteredModelStep(true);
    setStep(1);
  }
  // If models became ready outside Step 1 (e.g. the user configured a provider
  // in Settings while this page stayed kept under KeptPage), advance Step 1 → 2
  // instead of leaving onboarding pinned on Step 1.
  if (prevNeedsModel !== needsModel) {
    setPrevNeedsModel(needsModel);
    if (!needsModel && step === 1 && !agentNamed) {
      setStep(2);
      setPickerOpen(false);
    }
  }

  const retryLoadConfig = () => {
    setConfigLoading(true);
    setConfigError(null);
    setConfigRetry((n) => n + 1);
  };

  const activeStep: OnboardingStep = agentNamed && needsModel ? 1 : step;

  const invalidateProbe = useCallback(() => {
    probeSeq.current += 1;
    setFetchingModels(false);
    setFetchedModels(null);
    setManualModelMode(false);
    setPickerOpen(false);
    setNotice("");
    setProbeWarning(null);
  }, []);

  const fetchSettingsConfig = useCallback(() => {
    const seq = ++configFetchSeq.current;
    void fetch(api.settingsConfig)
      .then((res) => readJson<SettingsConfigResponse>(res))
      .then(
        (payload) => {
          if (seq !== configFetchSeq.current) return;
          setConfigError(null);
          const isInitial = loadedConfigRef.current === null;
          loadedConfigRef.current = payload;
          setConfig(payload);
          if (!formTouchedRef.current) {
            const nextForm = quickModelFormFromConfig(payload);
            const cur = formRef.current;
            const connectionChanged = !sameConnectionSettings(nextForm, cur);
            if (isInitial || connectionChanged) {
              if (!isInitial) {
                invalidateProbe();
                setActionError(null);
              }
              setForm(nextForm);
            }
          }
        },
        (err: unknown) => {
          if (seq === configFetchSeq.current && loadedConfigRef.current === null) {
            setConfigError(errorText(err));
          }
        }
      )
      .finally(() => {
        if (seq === configFetchSeq.current) setConfigLoading(false);
      });
  }, [invalidateProbe]);

  useEffect(() => {
    if (activeStep !== 1 || !pageShown) return;
    fetchSettingsConfig();
    const onSettingsChanged = () => {
      fetchSettingsConfig();
    };
    window.addEventListener("mandate:settings-changed", onSettingsChanged);
    return () => {
      configFetchSeq.current += 1;
      window.removeEventListener("mandate:settings-changed", onSettingsChanged);
    };
  }, [activeStep, configRetry, fetchSettingsConfig, pageShown]);

  const updateForm = (updater: QuickModelForm | ((current: QuickModelForm) => QuickModelForm)) => {
    formTouchedRef.current = true;
    const next = typeof updater === "function" ? updater(form) : updater;
    const connectionChanged = !sameConnectionSettings(next, form) || next.apiKey !== form.apiKey;
    if (next.providerId !== form.providerId && (codexFlow.session || codexFlow.startingOwnerKey)) {
      void codexFlow.cancel();
    }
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

  const handleSelectCategory = (category: SetupProviderCategory) => {
    if (category === categoryForProviderType(form.providerType)) return;
    formTouchedRef.current = true;
    invalidateProbe();
    setActionError(null);
    if (category !== "plan" && (codexFlow.session || codexFlow.startingOwnerKey)) {
      void codexFlow.cancel();
    }

    const savedId = findSavedProviderIdForCategory(config, category);
    if (savedId && config) {
      setForm(quickModelFormFromConfig(config, savedId));
      return;
    }
    if (category === "plan") {
      setForm(blankQuickModelForm("codex"));
    } else if (category === "acp") {
      setForm(blankQuickModelForm("acp", "codex"));
    } else {
      setForm(blankQuickModelForm("anthropic"));
    }
  };

  const handleSelectProvider = (nextType: ProviderType, nextAcpPreset?: AcpPreset) => {
    const resolvedPreset: AcpPreset = nextType === "acp" ? (nextAcpPreset ?? "codex") : form.acpPreset;
    if (nextType === form.providerType && (nextType !== "acp" || resolvedPreset === form.acpPreset)) {
      return;
    }
    formTouchedRef.current = true;
    invalidateProbe();
    setActionError(null);
    if (nextType !== "codex" && (codexFlow.session || codexFlow.startingOwnerKey)) {
      void codexFlow.cancel();
    }

    const savedId = findSavedProviderId(config, nextType, nextType === "acp" ? resolvedPreset : undefined);
    if (savedId && config) {
      setForm(quickModelFormFromConfig(config, savedId));
      return;
    }
    setForm(blankQuickModelForm(nextType, nextType === "acp" ? resolvedPreset : "codex"));
  };

  const applyFetchedModels = (
    models: ProviderModelCatalogItem[],
    providerType: ProviderType,
    successNotice: string,
    acpPreset?: AcpPreset
  ) => {
    setFetchedModels(models);
    setManualModelMode(false);
    setProbeWarning(null);
    setActionError(null);
    setNotice(successNotice);
    setForm((current) => {
      const planModels = providerType === "codex" ? models.map((m) => m.id) : current.planModels;
      const currentOk = Boolean(current.model.trim() && models.some((m) => m.id === current.model.trim()));
      if (currentOk) return { ...current, ...(planModels ? { planModels } : {}) };
      const preferred = pickPreferredOnboardingModel(providerType, models, acpPreset);
      return { ...current, model: preferred, ...(planModels ? { planModels } : {}) };
    });
    setPickerOpen(true);
  };

  const handleFetchModels = async () => {
    formTouchedRef.current = true;
    const providerId = form.providerId;
    const saved = providerId && config && Object.hasOwn(config.models.providers, providerId)
      ? config.models.providers[providerId]
      : undefined;
    const savedKeyConfigured = Boolean(saved && saved.type === form.providerType && saved.apiKeyConfigured);

    let acpPayload: ReturnType<typeof buildQuickAcpConfig> | null = null;
    let proxyOverride: string | undefined;
    if (form.providerType === "acp") {
      if (!form.acpCommand.trim()) {
        setActionError({ text: "ACP command is required." });
        return;
      }
      if (form.acpPreset === "agy" && form.acpAppDataDir.trim() && !isValidAcpAppDataDir(form.acpAppDataDir.trim())) {
        setActionError({ text: "Isolated data directory must be a simple folder name without slashes (cannot be antigravity-cli)." });
        return;
      }
      if (form.acpPreset === "codex" && form.acpModelProvider.trim() && !isValidCodexIdentifier(form.acpModelProvider.trim())) {
        setActionError({ text: "Model provider must contain only letters, digits, '.', '_', or '-'." });
        return;
      }
      acpPayload = buildQuickAcpConfig(form);
      if ("error" in acpPayload) {
        setActionError({ text: acpPayload.error });
        return;
      }
    } else {
      if (form.providerType === "openai-compatible" && !form.baseURL.trim()) {
        setActionError({ text: "Base URL is required." });
        return;
      }
      if (form.providerType !== "codex" && !savedKeyConfigured && !form.apiKey.trim()) {
        setActionError({ text: "API key is required.", field: "apiKey" });
        return;
      }
      const proxyError = validateProviderProxyInput(form.proxyMode, form.proxy);
      if (proxyError) {
        setActionError({ text: proxyError });
        return;
      }
      proxyOverride = resolveQuickProviderProxy(
        form,
        saved && saved.type === form.providerType ? saved : undefined
      );
    }

    const seq = ++probeSeq.current;
    setFetchingModels(true);
    setActionError(null);
    setProbeWarning(null);
    setNotice("");
    setPickerOpen(false);
    try {
      const result = await probeProviderModels(
        form.providerType === "acp"
          ? {
              type: "acp",
              ...(providerId ? { providerName: providerId } : {}),
              acp: acpPayload && "acp" in acpPayload ? acpPayload.acp : undefined
            }
          : form.providerType === "codex"
            ? {
                type: "codex",
                ...(providerId ? { providerName: providerId } : {}),
                ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {})
              }
            : {
                type: form.providerType,
                ...(providerId ? { providerName: providerId } : {}),
                baseURL: form.baseURL.trim(),
                ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
                ...(form.providerType === "kilo" ? { organizationId: form.organizationId.trim() } : {}),
                ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {})
              }
      );
      if (seq !== probeSeq.current) return;

      if ((result.source === "live" || result.source === "plan") && result.models.length > 0) {
        const label = providerTypeLabel(form.providerType, form.providerType === "acp" ? form.acpPreset : undefined);
        const count = result.models.length;
        applyFetchedModels(
          result.models,
          form.providerType,
          `Connected — loaded ${count} ${count === 1 ? "model" : "models"} from ${label}.`,
          form.providerType === "acp" ? form.acpPreset : undefined
        );
        return;
      }

      const httpCode = result.failure?.httpStatus;
      if (form.providerType !== "acp" && (httpCode === 401 || httpCode === 403)) {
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
        text: form.providerType === "acp"
          ? "Couldn't probe models from this CLI. Check the command or enter a model ID manually below."
          : "Couldn't fetch models from this endpoint. Enter a model ID manually below.",
        ...(result.failure?.message ? { detail: result.failure.message } : {})
      });
    } catch (err) {
      if (seq !== probeSeq.current) return;
      setActionError({ text: "Couldn't fetch models.", detail: errorText(err) });
    } finally {
      if (seq === probeSeq.current) setFetchingModels(false);
    }
  };

  const handleSignInCodex = async (mode: CodexLoginMode) => {
    if (!config) return;
    formTouchedRef.current = true;
    const nameError = validateDisplayName(form.displayName);
    if (nameError) {
      setActionError({ text: nameError });
      return;
    }
    const proxyError = validateProviderProxyInput(form.proxyMode, form.proxy);
    if (proxyError) {
      setActionError({ text: proxyError });
      return;
    }

    onSessionChange(true);
    writeSetupSessionActive(true);
    setSaving("codex");
    setActionError(null);
    setProbeWarning(null);
    setNotice("");

    let providerId =
      form.providerId && config.models.providers[form.providerId]?.type === "codex"
        ? form.providerId
        : findSavedProviderId(config, "codex");

    let nextForm: QuickModelForm = { ...form, providerType: "codex" };
    let codexProxyOverride: string | undefined;
    if (!providerId) {
      try {
        const initialProxy = resolveQuickProviderProxy(nextForm);
        const created = await createProvider({
          name: form.displayName.trim() || defaultDisplayName("codex"),
          type: "codex",
          models: [],
          serviceTier: "",
          ...(initialProxy !== undefined ? { proxy: initialProxy } : {})
        });
        providerId = created.id;
        loadedConfigRef.current = created.config;
        setConfig(created.config);
        const savedCreated = created.provider ?? created.config.models.providers[providerId];
        if (savedCreated) {
          nextForm = {
            ...nextForm,
            proxyMode: providerProxyModeOf(savedCreated.proxy),
            proxy: savedCreated.proxy === PROVIDER_PROXY_DIRECT ? "" : (savedCreated.proxy ?? ""),
            proxyAuthConfigured: Boolean(savedCreated.proxyAuthConfigured),
            clearProxyAuth: false
          };
        }
      } catch (err) {
        setSaving("");
        setActionError({ text: "Couldn't start ChatGPT sign-in.", detail: errorText(err) });
        return;
      }
    } else {
      codexProxyOverride = resolveQuickProviderProxy(nextForm, config.models.providers[providerId]);
    }

    const resolvedProviderId = providerId;
    nextForm = { ...nextForm, providerId: resolvedProviderId };
    formRef.current = nextForm;
    setForm(nextForm);
    const matchesSignedInForm = (signedInProvider: string) =>
      formRef.current.providerType === "codex"
      && formRef.current.providerId === signedInProvider;

    await codexFlow.start({
      ownerKey: "onboarding",
      providerName: resolvedProviderId,
      mode,
      ...(codexProxyOverride !== undefined ? { proxy: codexProxyOverride } : {}),
      onStarted: ({ mode: startedMode }) => {
        setSaving((current) => (current === "codex" ? "" : current));
        if (matchesSignedInForm(resolvedProviderId)) {
          setNotice(startedMode === "link" ? "Sign-in link ready." : "Browser sign-in opened.");
        }
      },
      onAuthenticated: async (signedInProvider, initialModels) => {
        if (matchesSignedInForm(signedInProvider)) setSaving("codex");
        try {
          let planModels = initialModels;
          setAuthenticatedCodexProviders((current) => {
            if (current.has(signedInProvider)) return current;
            const next = new Set(current);
            next.add(signedInProvider);
            return next;
          });
          if (planModels.length === 0) {
            const probed = await probeProviderModels({
              type: "codex",
              providerName: signedInProvider,
              ...(codexProxyOverride !== undefined ? { proxy: codexProxyOverride } : {})
            }).catch(() => null);
            if (probed && probed.models.length > 0) {
              planModels = probed.models.map((m) => m.id);
            }
          }
          await onReloadStatus();
          // If the user switched to another provider while the callback
          // exchange was already finishing, keep their newer selection intact.
          if (!matchesSignedInForm(signedInProvider)) return;
          const catalog: ProviderModelCatalogItem[] = planModels.map((id) => ({
            id,
            input: ["text", "image"],
            supportsReasoning: true
          }));
          setForm((current) => ({
            ...current,
            providerId: signedInProvider,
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
        } finally {
          setSaving((current) => (current === "codex" ? "" : current));
        }
      },
      onFailed: (detail) => {
        setSaving((current) => (current === "codex" ? "" : current));
        if (!matchesSignedInForm(resolvedProviderId)) return;
        setNotice("");
        setActionError({ text: "ChatGPT sign-in didn't finish.", detail });
      },
      onCancelled: () => {
        setSaving((current) => (current === "codex" ? "" : current));
        if (matchesSignedInForm(resolvedProviderId)) setNotice("");
      }
    });
  };

  const handleSaveModel = async () => {
    if (!config) return;
    const existingId = form.providerId && Object.hasOwn(config.models.providers, form.providerId)
      ? form.providerId
      : null;
    const saved = existingId ? config.models.providers[existingId] : undefined;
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
      let savedId: string;
      let latestConfig: SettingsConfigPayload;
      if (existingId && saved?.type === form.providerType) {
        const updated = await updateProvider(
          existingId,
          buildUpdateQuickProviderRequest(config, existingId, form, selectedCatalog)
        );
        savedId = updated.id;
        latestConfig = updated.config;
      } else {
        const created = await createProvider(buildCreateQuickProviderRequest(form, selectedCatalog));
        savedId = created.id;
        latestConfig = created.config;
        // Persist the assigned id immediately so retrying after a subsequent
        // default-route failure updates this provider instead of duplicating it.
        loadedConfigRef.current = latestConfig;
        setConfig(latestConfig);
        setForm((current) => ({ ...current, providerId: savedId }));
      }

      const desiredDefault = `${savedId}/${form.model.trim()}`;
      if (latestConfig.models.default.model !== desiredDefault) {
        latestConfig = await saveSettingsConfig(buildDefaultModelPatch(latestConfig, savedId, form.model));
      }

      loadedConfigRef.current = latestConfig;
      setConfig(latestConfig);
      setForm(quickModelFormFromConfig(latestConfig, savedId));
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
              <InlineError detail={configError} onRetry={retryLoadConfig}>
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
              onSelectCategory={handleSelectCategory}
              onSelectProvider={handleSelectProvider}
              fetchedModels={fetchedModels}
              fetchingModels={fetchingModels}
              manualModelMode={manualModelMode}
              setManualModelMode={setManualModelMode}
              pickerOpen={pickerOpen}
              setPickerOpen={setPickerOpen}
              onFetchModels={() => void handleFetchModels()}
              onSignInCodex={(mode) => void handleSignInCodex(mode)}
              codexSession={
                codexFlow.session
                && form.providerType === "codex"
                && Boolean(form.providerId)
                && form.providerId === codexFlow.session.providerName
                  ? codexFlow.session
                  : null
              }
              onCodexCompleteCallback={(callbackUrl) => void codexFlow.submitCallback(callbackUrl)}
              onCodexCancelLogin={() => void codexFlow.cancel()}
              onSave={() => void handleSaveModel()}
              authenticatedCodexProviders={authenticatedCodexProviders}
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
