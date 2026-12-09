import { useCallback, useEffect, useRef, useState } from "react";
import {
  buildCreateProviderRequest,
  buildModelsUpdateRequest,
  buildUpdateProviderRequest,
  makeNewProvider,
  providerFormsFromConfig,
  serializeProviderForm,
  type ModelForm,
  type ProviderCard,
  type ProviderForm,
  type ProviderSetupTemplateId
} from "./provider-form";
import { createProvider, deleteProvider, updateProvider } from "./settings-api";
import { JUST_SAVED_MS, saveError, useSettingsConfig, type FooterError, type SectionFooterState } from "./settings-config";
import {
  formatAcpArgs,
  formatAcpEnv,
  PROVIDER_PROXY_DIRECT,
  providerProxyModeOf,
  type ProviderSettings,
  type SettingsConfigResponse
} from "@shared/settings";

type CardSaveState = { saving: boolean; error: FooterError | null; justSaved: boolean };

const IDLE_SAVE_STATE: CardSaveState = { saving: false, error: null, justSaved: false };

/** Deep-enough clone: forms are only ever spread-updated, so one level of model rows suffices. */
function cloneProviderForm(form: ProviderForm): ProviderForm {
  return { ...form, models: form.models.map((model) => ({ ...model })) };
}

/**
 * Adopt a config-derived form into an existing card: keep the card's form id
 * and reuse model-row ids where the modelId matches, so React keys (and the
 * expanded/catalog bookkeeping keyed on them) stay stable across refreshes.
 * Spread-updates only — serializeProviderForm depends on stable key order.
 */
function adoptDerivedForm(card: ProviderCard, derived: ProviderForm): ProviderForm {
  const usedRowIds = new Set<string>();
  const models = derived.models.map((model) => {
    const existing = card.form.models.find(
      (row) => row.modelId === model.modelId && !usedRowIds.has(row.id)
    );
    if (!existing) return model;
    usedRowIds.add(existing.id);
    return { ...model, id: existing.id };
  });
  return { ...derived, id: card.form.id, models };
}

/**
 * Reconcile the card list with a fresh config. Cards match derived providers
 * by identity key `form.originalName || form.id`: clean cards re-derive form
 * and baseline; dirty cards keep their connection edits, take the saved
 * models (a saved provider's models are saved as they change, so the config
 * holds them; a model action builds on them) and re-derive the baseline;
 * unsaved local cards (baseline null) are always kept; saved cards that
 * vanished from the config are dropped; unmatched derived providers append.
 */
function reconcileCards(prev: ProviderCard[], config: SettingsConfigResponse): ProviderCard[] {
  const derivedForms = providerFormsFromConfig(config);
  const derivedByName = new Map(derivedForms.map((form) => [form.originalName, form]));
  const matchedNames = new Set<string>();
  const next: ProviderCard[] = [];
  for (const card of prev) {
    const key = card.form.originalName || card.form.id;
    const derived = derivedByName.get(key);
    if (!derived) {
      if (card.baseline === null) next.push(card);
      continue;
    }
    matchedNames.add(derived.originalName);
    const clean =
      card.baseline !== null &&
      serializeProviderForm(card.form) === serializeProviderForm(card.baseline);
    if (clean) {
      const form = adoptDerivedForm(card, derived);
      next.push({ form, baseline: cloneProviderForm(form) });
    } else {
      const { models } = adoptDerivedForm(card, derived);
      const nameEdited = card.baseline !== null && card.form.name !== card.baseline.name;
      const proxyEdited =
        card.baseline !== null &&
        (card.form.proxyMode !== card.baseline.proxyMode ||
          (card.form.proxyMode === "custom" && card.form.proxy !== card.baseline.proxy) ||
          card.form.clearProxyAuth);
      next.push({
        form: {
          ...card.form,
          name: nameEdited ? card.form.name : derived.name,
          ...(proxyEdited
            ? { proxyAuthConfigured: derived.proxyAuthConfigured }
            : {
                proxyMode: derived.proxyMode,
                proxy: derived.proxy,
                proxyAuthConfigured: derived.proxyAuthConfigured,
                clearProxyAuth: false
              }),
          models,
          configured: derived.configured,
          auth: derived.auth
        },
        baseline: cloneProviderForm(derived)
      });
    }
  }
  for (const derived of derivedForms) {
    if (matchedNames.has(derived.originalName)) continue;
    next.push({ form: derived, baseline: cloneProviderForm(derived) });
  }
  return next;
}

/** `onSaved` hears each provider save that landed, with its immutable id, saved form, and whether it was a rename-only update. */
export function useProviderCards({
  onSaved
}: {
  onSaved?: (providerId: string, saved: ProviderForm, meta: { renameOnly: boolean }) => void;
} = {}) {
  const { config, savePatch, mutateConfig } = useSettingsConfig();
  const onSavedRef = useRef(onSaved);
  useEffect(() => {
    onSavedRef.current = onSaved;
  });
  const [cards, setCards] = useState<ProviderCard[]>([]);
  const [saveStates, setSaveStates] = useState<Record<string, CardSaveState>>({});
  // Pane-level write lock. While any provider save, model save, or delete is
  // in flight, the ref guards every entry point synchronously and the state
  // disables other cards' Save buttons, delete actions, and model mutations.
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const justSavedTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  // Rebase on config change, same pattern as useSaveUnit in settings-config.
  useEffect(() => {
    if (!config) return;
    setCards((prev) => reconcileCards(prev, config));
  }, [config]);

  useEffect(
    () => () => {
      for (const timer of justSavedTimersRef.current.values()) clearTimeout(timer);
    },
    []
  );

  const patchSaveState = useCallback((cardId: string, patch: Partial<CardSaveState>) => {
    setSaveStates((prev) => ({
      ...prev,
      [cardId]: { ...(prev[cardId] ?? IDLE_SAVE_STATE), ...patch }
    }));
  }, []);

  const updateForm = (cardId: string, next: ProviderForm) => {
    setCards((prev) =>
      prev.map((card) => (card.form.id === cardId ? { ...card, form: next } : card))
    );
  };

  const appendCard = (templateId: ProviderSetupTemplateId): ProviderForm => {
    const form = makeNewProvider(
      cards.map((card) => card.form),
      templateId
    );
    setCards((prev) => [...prev, { form, baseline: null }]);
    return form;
  };

  const saveCard = (cardId: string) => {
    const card = cards.find((item) => item.form.id === cardId);
    if (!card || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const snapshot = card.form;
    const baseline = card.baseline;
    patchSaveState(cardId, { saving: true, error: null, justSaved: false });
    void (async () => {
      let sent = false;
      try {
        let savedId: string;
        let kept: ProviderSettings | undefined;
        let renameOnly = false;
        if (baseline === null) {
          const body = buildCreateProviderRequest(snapshot);
          sent = true;
          const result = await mutateConfig(() => createProvider(body));
          savedId = result.id;
          kept = result.provider ?? (Object.hasOwn(result.config.models.providers, savedId)
            ? result.config.models.providers[savedId]
            : undefined);
        } else {
          savedId = baseline.originalName;
          const update = buildUpdateProviderRequest(snapshot, baseline);
          renameOnly = update.renameOnly;
          sent = true;
          const result = await mutateConfig(() => updateProvider(savedId, update.body));
          kept = result.provider ?? (Object.hasOwn(result.config.models.providers, savedId)
            ? result.config.models.providers[savedId]
            : undefined);
        }
        const savedDisplayName = kept?.name?.trim() || snapshot.name.trim() || savedId;
        // The connection fields as the server keeps them (trimmed; an empty one
        // may be filled in): what the baseline, the fields and the check go by.
        // Edits typed while the save was in flight stay as edited.
        const savedProxyMode = kept
          ? kept.type === "acp"
            ? "system"
            : providerProxyModeOf(kept.proxy)
          : snapshot.proxyMode;
        const savedProxy = kept
          ? kept.type === "acp" || kept.proxy === PROVIDER_PROXY_DIRECT
            ? ""
            : (kept.proxy ?? "")
          : snapshot.proxyMode === "custom"
            ? snapshot.proxy.trim()
            : "";
        const savedProxyAuthConfigured = kept
          ? kept.type === "acp"
            ? false
            : Boolean(kept.proxyAuthConfigured)
          : snapshot.proxyAuthConfigured;
        const savedConnection = {
          baseURL: typeof kept?.baseURL === "string" ? kept.baseURL : snapshot.baseURL,
          organizationId: typeof kept?.organizationId === "string" ? kept.organizationId : snapshot.organizationId,
          proxyMode: savedProxyMode,
          proxy: savedProxy,
          proxyAuthConfigured: savedProxyAuthConfigured,
          clearProxyAuth: false,
          ...(kept?.type === "acp" && kept.acp
            ? {
                acpPreset: kept.acp.preset ?? snapshot.acpPreset,
                acpCommand: kept.acp.command,
                acpArgs: formatAcpArgs(kept.acp.args),
                acpAppDataDir: kept.acp.appDataDir ?? "",
                acpModelProvider: kept.acp.modelProvider ?? "",
                acpEnv: formatAcpEnv(kept.acp.env)
              }
            : {})
        };
        const savedConfigured = kept ? kept.apiKeyConfigured : snapshot.configured;
        const savedAuth = kept ? kept.auth : snapshot.auth;
        const promotedBaseline: ProviderForm = {
          ...cloneProviderForm(snapshot),
          originalName: savedId,
          name: savedDisplayName,
          apiKey: "",
          clearApiKey: false,
          configured: savedConfigured,
          auth: savedAuth,
          ...savedConnection
        };
        // Baseline promotion: the card's immutable identity (`originalName`)
        // moves to the server-assigned `savedId`, and any duplicate card that
        // `reconcileCards` may have appended while this save resolved is dropped.
        // Display names are editable at any time, so a name typed while the
        // save was in flight is preserved as a dirty edit.
        setCards((prev) =>
          prev
            .filter((item) => item.form.id === cardId || item.form.originalName !== savedId)
            .map((item) => {
              if (item.form.id !== cardId) return item;
              const proxyUntouched =
                item.form.proxyMode === snapshot.proxyMode &&
                item.form.proxy === snapshot.proxy &&
                item.form.clearProxyAuth === snapshot.clearProxyAuth;
              return {
                form: {
                  ...item.form,
                  originalName: savedId,
                  name: item.form.name === snapshot.name ? savedDisplayName : item.form.name,
                  apiKey: item.form.apiKey === snapshot.apiKey ? "" : item.form.apiKey,
                  clearApiKey: item.form.clearApiKey === snapshot.clearApiKey ? false : item.form.clearApiKey,
                  configured: savedConfigured,
                  auth: savedAuth,
                  baseURL: item.form.baseURL === snapshot.baseURL ? savedConnection.baseURL : item.form.baseURL,
                  organizationId: item.form.organizationId === snapshot.organizationId ? savedConnection.organizationId : item.form.organizationId,
                  proxyMode: proxyUntouched ? savedConnection.proxyMode : item.form.proxyMode,
                  proxy: proxyUntouched ? savedConnection.proxy : item.form.proxy,
                  proxyAuthConfigured: savedConnection.proxyAuthConfigured,
                  clearProxyAuth: proxyUntouched ? false : item.form.clearProxyAuth,
                  ...(kept?.type === "acp" && kept.acp
                    ? {
                        acpPreset: item.form.acpPreset === snapshot.acpPreset ? (kept.acp.preset ?? snapshot.acpPreset) : item.form.acpPreset,
                        acpCommand: item.form.acpCommand === snapshot.acpCommand ? kept.acp.command : item.form.acpCommand,
                        acpArgs: item.form.acpArgs === snapshot.acpArgs ? formatAcpArgs(kept.acp.args) : item.form.acpArgs,
                        acpAppDataDir: item.form.acpAppDataDir === snapshot.acpAppDataDir ? (kept.acp.appDataDir ?? "") : item.form.acpAppDataDir,
                        acpModelProvider: item.form.acpModelProvider === snapshot.acpModelProvider ? (kept.acp.modelProvider ?? "") : item.form.acpModelProvider,
                        acpEnv: item.form.acpEnv === snapshot.acpEnv ? formatAcpEnv(kept.acp.env) : item.form.acpEnv
                      }
                    : {})
                },
                baseline: promotedBaseline
              };
            })
        );
        patchSaveState(cardId, { saving: false, error: null, justSaved: true });
        onSavedRef.current?.(savedId, promotedBaseline, { renameOnly });
        const existing = justSavedTimersRef.current.get(cardId);
        if (existing) clearTimeout(existing);
        justSavedTimersRef.current.set(
          cardId,
          setTimeout(() => {
            justSavedTimersRef.current.delete(cardId);
            patchSaveState(cardId, { justSaved: false });
          }, JUST_SAVED_MS)
        );
      } catch (err) {
        patchSaveState(cardId, {
          saving: false,
          error: saveError(err, sent),
          justSaved: false
        });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    })();
  };

  /**
   * Saves a provider's models and nothing else via PATCH: connection or display
   * name edits not saved yet stay edits (and the save bar stays for them). A
   * provider not saved yet only takes them into its form: its first Save sends
   * them. Rejects on failure — the caller says why.
   */
  const saveModels = async (cardId: string, models: ModelForm[]): Promise<void> => {
    const card = cards.find((item) => item.form.id === cardId);
    if (!card) return;
    const baseline = card.baseline;
    if (baseline === null) {
      updateForm(cardId, { ...card.form, models });
      return;
    }
    // The page locks what saves while a write is on its way; a click that
    // slips past the render still finds the lock.
    if (busyRef.current) throw new Error("Another save is on its way. Try again.");
    busyRef.current = true;
    setBusy(true);
    try {
      const body = buildModelsUpdateRequest(baseline, models);
      await mutateConfig(() => updateProvider(baseline.originalName, body));
      setCards((prev) =>
        prev.map((item) =>
          item.form.id === cardId && item.baseline
            ? {
                form: { ...item.form, models },
                baseline: { ...item.baseline, models: models.map((model) => ({ ...model })) }
              }
            : item
        )
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  /**
   * A saved ChatGPT plan provider with no models takes the ones its sign-in
   * listed; the first becomes the default model when none is set. The server
   * merges them into the config as saved when the save lands (models.planModels),
   * so nothing saved meanwhile, here or elsewhere, is undone. It holds the
   * page's write lock like any save. Rejects on failure.
   */
  const addSignedInModels = async (providerId: string, modelIds: readonly string[]): Promise<void> => {
    if (modelIds.length === 0) return;
    for (let waited = 0; busyRef.current; waited += 100) {
      if (waited >= 10_000) throw new Error("Another save is on its way. Try again.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    busyRef.current = true;
    setBusy(true);
    try {
      // The answer is the config as saved: the cards rebase on it.
      await savePatch({ models: { planModels: { provider: providerId, models: [...modelIds] } } });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  /** Throws on save failure (including 409 ProviderInUseApiError) — the caller
   *  surfaces the error. Unsaved cards drop locally. */
  const deleteCard = async (cardId: string): Promise<void> => {
    const card = cards.find((item) => item.form.id === cardId);
    if (!card || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (card.baseline !== null) {
        const providerId = card.baseline.originalName;
        await mutateConfig(() => deleteProvider(providerId));
      }
      setCards((prev) => prev.filter((item) => item.form.id !== cardId));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const setCardError = (cardId: string, error: FooterError | null) => {
    patchSaveState(cardId, { error, justSaved: false });
  };

  const footerFor = (card: ProviderCard): SectionFooterState => {
    const state = saveStates[card.form.id] ?? IDLE_SAVE_STATE;
    const dirty =
      card.baseline === null ||
      serializeProviderForm(card.form) !== serializeProviderForm(card.baseline);
    return {
      dirty,
      saving: state.saving,
      error: state.error,
      justSaved: state.justSaved,
      // Lock the other cards while any write is in flight; the in-flight
      // card's own button is already disabled via `saving` ("Saving…").
      disabled: busy && !state.saving,
      onSave: () => saveCard(card.form.id)
    };
  };

  return { cards, busy, updateForm, appendCard, saveModels, addSignedInModels, deleteCard, setCardError, footerFor };
}
