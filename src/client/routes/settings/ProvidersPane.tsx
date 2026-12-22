import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { arrayMove } from "@/lib/array-move";
import { ChevronLeft, Plus } from "lucide-react";
import { InlineError } from "@/components/ViewState";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { api } from "@/lib/api-paths";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import { withParam } from "@/lib/url-params";
import type { ProviderModelsResponseEnvelope } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { inUseLine, providerGroupLabel, providerGroupOf, providerRoutingUses, type ProviderGroup } from "./provider-display";
import {
  PROVIDER_SETUP_TEMPLATES,
  buildDraftProbeRequest,
  connectionOf,
  parseProviderQuotaPausePercent,
  providerFormSupportsQuota,
  providerKey,
  resolveProviderProxyUpdate,
  type ProviderCard,
  type ProviderForm,
  type ProviderSetupTemplateId
} from "./provider-form";
import type { PickerAutoOpenReason } from "./AddModelsPanel";
import { AllModelsPanel } from "./AllModelsPanel";
import { ProviderModels, RemoveBlocked, type ProviderCatalog } from "./ProviderModels";
import { ProviderPage, type ProviderMove, type ProviderTab } from "./ProviderPage";
import { ProviderRail, type RailSelection } from "./ProviderRail";
import { logoutCodex as signOutCodex, probeProviderModels, ProviderInUseApiError, readJson } from "./settings-api";
import { useCodexLoginFlow, type CodexLoginMode } from "./codex-login-flow";
import { useSettingsConfig, type FooterError } from "./settings-config";
import { supportsAcpQuota, type SettingsConfigResponse } from "@shared/settings";
import { useProviderCards } from "./useProviderCards";
import { checkFor, useProviderChecks, type ProviderCheckState } from "./useProviderChecks";
import { useProviderPricing } from "./usePricing";

type ProviderModelsPayload = Extract<ProviderModelsResponseEnvelope, { ok: true }>;
const EMPTY_CATALOG: ProviderCatalog = { models: [], source: "configured" };
/** Before any list: a saved provider is being asked; a new one has nothing
 *  to ask with until it is saved. */
const LOADING_CATALOG: ProviderCatalog = { models: [], source: "loading" };
const UNSAVED_CATALOG: ProviderCatalog = { models: [], source: "unsaved" };
/** The list asks for checks no older than this; the server answers older
 *  ones by listing the provider's models again. */
const LIST_CHECK_MAX_AGE_MS = 60 * 60_000;
/** The `provider` param of All models: no provider id can be it. */
const ALL_MODELS_PARAM = "@models";
/** From this width the list sits beside the provider; narrower, a row leads
 *  to the provider's own page. */
const SPLIT_MIN_WIDTH = 680;

/** Whether the pane is wide enough for the list beside the provider, read
 *  before paint when the container mounts (even after a loading state) so the
 *  first rendered frame is the right layout. */
function useSplitLayout(el: HTMLElement | null): boolean {
  const [split, setSplit] = useState(false);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setSplit(el.clientWidth >= SPLIT_MIN_WIDTH);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return split;
}

/** The `provider` search param of a card: a saved provider's name, or the
 *  client id of one not saved yet (a reload drops it, as it drops the card). */
function providerParam(card: ProviderCard): string {
  return card.baseline === null ? `~${card.form.id}` : providerKey(card.form);
}

/** The card a `provider` param names: a new card by its id even once saved,
 *  until the URL catches up with its name. */
function cardForParam(cards: ProviderCard[], param: string | null): ProviderCard | null {
  if (!param) return null;
  if (param.startsWith("~")) return cards.find((card) => card.form.id === param.slice(1)) ?? null;
  return cards.find((card) => card.baseline !== null && providerKey(card.form) === param) ?? null;
}

/** Whether a freshly saved non-OAuth provider has enough connection details to
 *  open the model picker right away. */
function isReadyForModels(saved: ProviderForm): boolean {
  if (saved.type === "codex" || saved.type === "cindy") return false;
  if (saved.type === "acp") return saved.acpCommand.trim() !== "";
  if (saved.type === "custom") return saved.configured || saved.baseURL.trim() !== "";
  return saved.configured;
}

/**
 * Settings › Providers: the providers' list (search, All models, two groups
 * in the user's order) beside the provider it opens (`?provider=`), or, on a
 * narrow screen, a list whose rows open a page of their own. Each provider
 * saves on its own (useProviderCards). What is done to a saved provider's
 * models is saved at once; its connection waits for the page's Save, which
 * checks it too.
 */
export function ProvidersPane() {
  const { config, reload } = useSettingsConfig();
  const { checks, runCheck } = useProviderChecks();
  const [autoOpenPicker, setAutoOpenPicker] = useState<{
    cardId: string;
    reason: PickerAutoOpenReason;
    seq: number;
  } | null>(null);
  const autoOpenSeqRef = useRef(0);
  const clearAutoOpenPicker = useCallback(() => setAutoOpenPicker(null), []);
  const {
    cards, busy, updateForm, appendCard, saveCardAsync, saveModels, addSignedInModels, deleteCard, setCardError, footerFor,
    reorderCards, discardCard
  } =
    useProviderCards({
      onSaved: (providerId, saved, { renameOnly, created, editedInFlight }) => {
        if (renameOnly) return;
        runCheck(providerId, 0, connectionOf(saved));
        // A save can change what the provider lists (a key fixed): drop any
        // cached catalog so the next Add/Edit model dialog reads the fresh list
        // (and hits the server cache populated by runCheck) instead of issuing
        // a duplicate concurrent fetch alongside /check.
        invalidateCatalog(saved.id);
        useAcpQuotaStore.getState().markStale();
        if (
          (saved.type === "acp" &&
            supportsAcpQuota({ preset: saved.acpPreset, modelProvider: saved.acpModelProvider })) ||
          (saved.type === "opencode-go" && saved.configured)
        ) {
          void useAcpQuotaStore.getState().refreshProvider(providerId);
        }
        if (
          created &&
          !editedInFlight &&
          saved.models.length === 0 &&
          isReadyForModels(saved) &&
          mountedRef.current &&
          selectedIdRef.current === saved.id
        ) {
          showTab(saved.id, "models");
          setAutoOpenPicker({ cardId: saved.id, reason: "created", seq: ++autoOpenSeqRef.current });
        }
      }
    });
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [catalogs, setCatalogs] = useState<Record<string, ProviderCatalog>>({});
  const [draftCatalogs, setDraftCatalogs] = useState<Record<string, { connection: string; catalog: ProviderCatalog }>>({});
  const [catalogVersions, setCatalogVersions] = useState<Record<string, number>>({});
  const catalogRequestedRef = useRef(new Set<string>());
  const [authBusyId, setAuthBusyId] = useState("");
  const [authNotices, setAuthNotices] = useState<Record<string, string>>({});
  const codexFlow = useCodexLoginFlow();
  const [setupOpen, setSetupOpen] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const split = useSplitLayout(rootEl);
  const [query, setQuery] = useState("");
  // Each provider's open tab while the pane is up: Models, unless it is not
  // saved yet (its connection comes first).
  const [tabs, setTabs] = useState<Record<string, ProviderTab>>({});
  const showTab = (cardId: string, tab: ProviderTab) => setTabs((prev) => ({ ...prev, [cardId]: tab }));
  // Checks of providers not saved yet: what their key or command lists, for
  // the connection it was asked with.
  const [draftChecks, setDraftChecks] = useState<Record<string, ProviderCheckState>>({});
  const draftCheckSeqRef = useRef<Record<string, number>>({});
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const [orderError, setOrderError] = useState<FooterError | null>(null);
  const [savingModels, setSavingModels] = useState(false);

  const [defaultCardId, setDefaultCardId] = useState<string | null>(null);
  const param = searchParams.get("provider");
  const showAll = param === ALL_MODELS_PARAM;
  const linked = showAll ? null : cardForParam(cards, param);
  // Beside the list, a provider is always shown: the one linked, else the
  // initial default (sticky across reorders and split -> stacked resizes until
  // the user navigates away or goes back to the list).
  const stickyDefault = !param && defaultCardId
    ? (cards.find((card) => card.form.id === defaultCardId) ?? null)
    : null;
  const selected = linked ?? (!param ? (stickyDefault ?? (split ? (cards[0] ?? null) : null)) : null);
  if (split && !param && selected && defaultCardId !== selected.form.id) {
    setDefaultCardId(selected.form.id);
  }
  if (param && defaultCardId !== null) {
    setDefaultCardId(null);
  }
  // A link from a call in Activity names its model too: its dialog opens,
  // and the link forgets it (Back or a reload does not open it again).
  const modelParam = searchParams.get("model");
  const dropModelParam = useCallback(() => {
    setSearchParams((prev) => withParam(prev, "model", null), { replace: true, state: location.state });
  }, [setSearchParams, location.state]);
  // What Automatic finds for the saved models, read again when what it
  // depends on is saved.
  const pricing = useProviderPricing(
    selected?.baseline ? providerKey(selected.form) : null,
    selected?.baseline ? pricingVersion(selected.baseline) : ""
  );
  const fromList = (location.state as { fromProviders?: boolean } | null)?.fromProviders === true;

  // Showing the list checks every saved provider with a key, from a result
  // up to an hour old: the list says which ones work without a fetch each visit.
  const listShown = split || (linked === null && !showAll);
  // Keyed by the saved connection too: settings changed elsewhere (another
  // tab, the config file) and read by Refresh are checked again.
  const keyedProviders = JSON.stringify(
    cards
      .filter(
        (card) =>
          card.baseline !== null &&
          card.baseline.type !== "codex" &&
          card.baseline.type !== "cindy" &&
          card.baseline.type !== "acp" &&
          card.baseline.configured
      )
      .map((card) => [providerKey(card.form), connectionOf(card.baseline!)])
  );
  useEffect(() => {
    if (!listShown) return;
    for (const [name, connection] of JSON.parse(keyedProviders) as Array<[string, string]>) {
      runCheck(name, LIST_CHECK_MAX_AGE_MS, connection);
    }
  }, [listShown, keyedProviders, runCheck]);

  // A link naming no saved provider shows the list and goes: kept, it
  // would open a provider made later under that name by itself (another
  // tab, the config file, read by Refresh). Read from the config, not the
  // cards, which are empty on the first render.
  const providers = config?.models.providers;
  useEffect(() => {
    if (!providers || !param || param.startsWith("~") || param === ALL_MODELS_PARAM || Object.hasOwn(providers, param)) return;
    setSearchParams((prev) => withParam(withParam(prev, "provider", null), "model", null), { replace: true, state: location.state });
  }, [providers, param, setSearchParams, location.state]);
  // A model named with no provider has nothing to open.
  useEffect(() => {
    if (providers && (!param || param === ALL_MODELS_PARAM) && modelParam !== null) dropModelParam();
  }, [providers, param, modelParam, dropModelParam]);

  // The quota a rail row shows: read once the pane is up.
  useEffect(() => {
    void useAcpQuotaStore.getState().ensureLoaded({ silent: true });
  }, []);

  // A new provider's first save: the URL takes its saved name.
  useEffect(() => {
    if (!selected || !param?.startsWith("~") || selected.baseline === null) return;
    setSearchParams((prev) => withParam(prev, "provider", providerKey(selected.form)), { replace: true, state: location.state });
  }, [selected, param, setSearchParams, location.state]);

  const setAuthNotice = (cardId: string, notice: string) => {
    setAuthNotices((prev) => ({ ...prev, [cardId]: notice }));
  };

  /** A provider's newest catalog request: an answer to an older one (a
   *  save landed since, with another key or address) is dropped. */
  const catalogRequestRef = useRef(new Map<string, number>());
  const nextCatalogRequest = (cardId: string) => {
    const request = (catalogRequestRef.current.get(cardId) ?? 0) + 1;
    catalogRequestRef.current.set(cardId, request);
    return () => catalogRequestRef.current.get(cardId) === request;
  };

  const ensureCatalog = async (card: ProviderCard) => {
    const cardId = card.form.id;
    const providerName = card.form.originalName;
    if (!providerName || catalogRequestedRef.current.has(cardId)) return;
    catalogRequestedRef.current.add(cardId);
    const current = nextCatalogRequest(cardId);
    try {
      const res = await fetch(api.settingsProviderModels(providerName));
      const payload = await readJson<ProviderModelsPayload>(res);
      if (!current()) return;
      setCatalogs((prev) => ({
        ...prev,
        [cardId]: { models: payload.models, source: payload.source }
      }));
    } catch {
      if (!current()) return;
      // Show the degraded state, but let the next open retry: a fetch that
      // raced a dev-server restart must not pin "unavailable" for the session.
      catalogRequestedRef.current.delete(cardId);
      setCatalogs((prev) => ({ ...prev, [cardId]: EMPTY_CATALOG }));
    }
  };

  /** Drops any loaded or in-flight catalog for `cardId` so the next Add/Edit
   *  model dialog fetches fresh models on demand. */
  const invalidateCatalog = (cardId: string) => {
    catalogRequestedRef.current.delete(cardId);
    nextCatalogRequest(cardId);
    setCatalogs((prev) => {
      if (!(cardId in prev)) return prev;
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
    setCatalogVersions((prev) => ({ ...prev, [cardId]: (prev[cardId] ?? 0) + 1 }));
  };

  /** Re-ask the provider (busts the server's hourly cache). */
  const refreshCatalog = async (card: ProviderCard) => {
    const providerName = card.form.originalName;
    if (!providerName) return;
    const current = nextCatalogRequest(card.form.id);
    try {
      const res = await fetch(api.settingsProviderModels(providerName, { refresh: true }));
      const payload = await readJson<ProviderModelsPayload>(res);
      if (!current()) return;
      setCatalogs((prev) => ({
        ...prev,
        [card.form.id]: { models: payload.models, source: payload.source }
      }));
    } catch {
      if (!current()) return;
      // Keep the previous catalog. With none yet, this was the newest
      // request and the first one's answer is dropped: show the degraded
      // state, and let the next open ask again (as ensureCatalog's failure).
      catalogRequestedRef.current.delete(card.form.id);
      setCatalogs((prev) => (prev[card.form.id] ? prev : { ...prev, [card.form.id]: EMPTY_CATALOG }));
    }
  };

  const selectedId = selected?.form.id;
  const mountedRef = useRef(true);
  const selectedIdRef = useRef<string | undefined>(selectedId);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  /** Opens `key` (a provider, or All models): beside the list it replaces
   *  what was shown; on a narrow screen it is a page of its own, a new
   *  history entry, and Back returns to the list. The list never keeps a
   *  param of its own: one that named nothing (a stale link) could name a
   *  provider made later, and Back would open it. `modelId` opens that
   *  model's settings. */
  const openKey = (key: string, modelId: string | null = null) => {
    if (savingModels) return;
    setDefaultCardId(null);
    if (split) {
      setSearchParams((prev) => withParam(withParam(prev, "provider", key), "model", modelId), { replace: true, state: location.state });
      return;
    }
    if (param !== null) setSearchParams((prev) => withParam(withParam(prev, "provider", null), "model", null), { replace: true });
    setSearchParams((prev) => withParam(withParam(prev, "provider", key), "model", modelId), { state: { fromProviders: true } });
  };

  const openProvider = (card: ProviderCard) => openKey(providerParam(card));

  const openModel = (card: ProviderCard, modelId: string) => {
    if (savingModels) return;
    showTab(card.form.id, "models");
    openKey(providerParam(card), card.baseline ? modelId : null);
  };

  const backToList = () => {
    if (savingModels) return;
    setDefaultCardId(null);
    if (fromList) navigate(-1);
    else setSearchParams((prev) => withParam(withParam(prev, "provider", null), "model", null), { replace: true });
  };

  const addProvider = (templateId: ProviderSetupTemplateId) => {
    if (savingModels) return;
    const form = appendCard(templateId);
    setSetupOpen(false);
    setQuery("");
    showTab(form.id, "connection");
    openKey(`~${form.id}`);
  };

  /** A group's providers in a new order (card ids): the other group's keep
   *  their places in the saved order. Saved at once. */
  const reorderGroup = (_group: ProviderGroup, orderedIds: string[]) => {
    const moved = new Set(orderedIds);
    let next = 0;
    const order = cards.map((card) => (moved.has(card.form.id) ? orderedIds[next++]! : card.form.id));
    setOrderError(null);
    void reorderCards(order)
      .then(() => {
        useAcpQuotaStore.getState().markStale();
      })
      .catch((err: unknown) => {
        setOrderError({ message: "Couldn't save the order.", detail: errorText(err) });
      });
  };

  const moveOf = (card: ProviderCard): ProviderMove | null => {
    if (!card.baseline) return null;
    const group = providerGroupOf(card.form);
    const members = cards.filter((item) => item.baseline !== null && providerGroupOf(item.form) === group).map((item) => item.form.id);
    const index = members.indexOf(card.form.id);
    return {
      groupLabel: providerGroupLabel(group),
      canMoveUp: index > 0,
      canMoveDown: index >= 0 && index < members.length - 1,
      onMove: (delta) => {
        const to = index + delta;
        if (index < 0 || to < 0 || to >= members.length) return;
        reorderGroup(group, arrayMove(members, index, to));
      }
    };
  };

  /** A provider not saved yet, checked with what it has: its models are
   *  listed to pick from before anything is saved. */
  const checkDraft = async (card: ProviderCard) => {
    const cardId = card.form.id;
    let request;
    try {
      request = buildDraftProbeRequest(card.form);
    } catch (err) {
      setCardError(cardId, { message: errorText(err) });
      return;
    }
    const connection = draftConnectionOf(card.form);
    const seq = (draftCheckSeqRef.current[cardId] ?? 0) + 1;
    draftCheckSeqRef.current[cardId] = seq;
    const isCurrent = () => {
      if (!mountedRef.current || draftCheckSeqRef.current[cardId] !== seq) return false;
      const latest = cardsRef.current.find((item) => item.form.id === cardId);
      return latest !== undefined && latest.baseline === null && draftConnectionOf(latest.form) === connection;
    };
    const clearPending = () => {
      if (!mountedRef.current || draftCheckSeqRef.current[cardId] !== seq) return;
      setDraftChecks((prev) => {
        const existing = prev[cardId];
        if (!existing || existing.phase !== "checking" || existing.connection !== connection) return prev;
        const next = { ...prev };
        delete next[cardId];
        return next;
      });
    };
    setCardError(cardId, null);
    setDraftChecks((prev) => ({ ...prev, [cardId]: { phase: "checking", connection } }));
    setDraftCatalogs((prev) => {
      if (!(cardId in prev)) return prev;
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
    const checkedAt = () => new Date().toISOString();
    try {
      const payload = await probeProviderModels(request);
      if (!isCurrent()) {
        clearPending();
        return;
      }
      if (payload.failure) {
        setDraftChecks((prev) => ({
          ...prev,
          [cardId]: { phase: "done", connection, check: { result: "failed", message: payload.failure!.message, httpStatus: payload.failure!.httpStatus, checkedAt: checkedAt() } }
        }));
        return;
      }
      setDraftChecks((prev) => ({
        ...prev,
        [cardId]: { phase: "done", connection, check: { result: "ready", modelCount: payload.listedCount ?? payload.models.length, checkedAt: checkedAt() } }
      }));
      setDraftCatalogs((prev) => ({ ...prev, [cardId]: { connection, catalog: { models: payload.models, source: payload.source } } }));
      setCatalogVersions((prev) => ({ ...prev, [cardId]: (prev[cardId] ?? 0) + 1 }));
      if (payload.models.length > 0 && selectedIdRef.current === cardId) {
        showTab(cardId, "models");
        setAutoOpenPicker({ cardId, reason: "checked", seq: ++autoOpenSeqRef.current });
      }
    } catch (err) {
      if (!isCurrent()) {
        clearPending();
        return;
      }
      setDraftChecks((prev) => ({
        ...prev,
        [cardId]: { phase: "done", connection, check: { result: "failed", message: errorText(err), checkedAt: checkedAt() } }
      }));
    }
  };

  // Sign-in guard messages surface in the page's save bar.
  const startCodexLogin = async (card: ProviderCard, mode: CodexLoginMode) => {
    const cardId = card.form.id;
    let providerId = card.form.originalName;
    let proxyOverride: string | undefined;

    if (card.baseline === null) {
      if (card.form.type !== "codex") {
        setCardError(cardId, { message: "Save this provider before signing in." });
        return;
      }
      setAuthNotice(cardId, "");
      const savedId = await saveCardAsync(cardId);
      if (!savedId || !mountedRef.current || selectedIdRef.current !== cardId) return;
      providerId = savedId;
    } else {
      if (
        !providerId
        || !config
        || !Object.hasOwn(config.models.providers, providerId)
        || config.models.providers[providerId]?.type !== "codex"
      ) {
        setCardError(cardId, { message: "Save this provider before signing in." });
        return;
      }

      try {
        proxyOverride = resolveProviderProxyUpdate(card.form, card.baseline);
      } catch (err) {
        setCardError(cardId, { message: errorText(err) });
        return;
      }

      setCardError(cardId, null);
      setAuthNotice(cardId, "");
    }

    await codexFlow.start({
      ownerKey: cardId,
      providerName: providerId,
      mode,
      ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {}),
      onStarted: ({ mode: startedMode }) => {
        setAuthNotice(cardId, startedMode === "link" ? "Sign-in link ready." : "Browser sign-in opened.");
      },
      onAuthenticated: async (signedInProvider, models) => {
        setAuthBusyId(cardId);
        try {
          await addSignedInModels(signedInProvider, models);
          await reload();
          // What Add models lists changed with the account.
          invalidateCatalog(cardId);
          setAuthNotice(cardId, "Signed in with ChatGPT.");
        } finally {
          setAuthBusyId("");
        }
      },
      onFailed: (detail) => {
        setAuthNotice(cardId, "");
        setCardError(cardId, { message: "Couldn't sign in.", detail });
      },
      onCancelled: () => {
        setAuthNotice(cardId, "");
      }
    });
  };

  const logoutCodex = async (card: ProviderCard) => {
    const cardId = card.form.id;
    const providerId = card.form.originalName;
    if (!providerId) return;
    if (codexFlow.session?.ownerKey === cardId || codexFlow.startingOwnerKey === cardId) {
      codexFlow.cancel();
    }

    setAuthBusyId(cardId);
    setCardError(cardId, null);
    setAuthNotice(cardId, "");
    try {
      await signOutCodex(providerId);
      await reload();
      invalidateCatalog(cardId);
      setAuthNotice(cardId, "Signed out.");
    } catch (err) {
      setCardError(cardId, { message: "Couldn't sign out.", detail: errorText(err) });
    } finally {
      setAuthBusyId("");
    }
  };

  const prepareCindyAuth = async (card: ProviderCard): Promise<string | null> => {
    const cardId = card.form.id;
    if (card.baseline !== null) {
      const providerId = card.form.originalName;
      if (
        !providerId
        || !config
        || !Object.hasOwn(config.models.providers, providerId)
        || config.models.providers[providerId]?.type !== "cindy"
      ) {
        setCardError(cardId, { message: "Save this provider before signing in." });
        return null;
      }
      return providerId;
    }
    if (card.form.type !== "cindy") {
      setCardError(cardId, { message: "Save this provider before signing in." });
      return null;
    }
    setAuthNotice(cardId, "");
    const savedId = await saveCardAsync(cardId);
    if (!savedId || !mountedRef.current || selectedIdRef.current !== cardId) return null;
    return savedId;
  };

  const handleCindyAuthenticated = async (card: ProviderCard) => {
    const cardId = card.form.id;
    setAuthBusyId(cardId);
    setCardError(cardId, null);
    try {
      await reload();
      invalidateCatalog(cardId);
      useAcpQuotaStore.getState().markStale();
      if (card.form.originalName) {
        void useAcpQuotaStore.getState().refreshProvider(card.form.originalName);
      }
      setAuthNotice(cardId, "Signed in to Cindy.");
      if (mountedRef.current && selectedIdRef.current === cardId) {
        showTab(cardId, "models");
        setAutoOpenPicker({ cardId, reason: "signed-in", seq: ++autoOpenSeqRef.current });
      }
    } catch (err) {
      setCardError(cardId, { message: "Signed in, but couldn't refresh settings.", detail: errorText(err) });
    } finally {
      setAuthBusyId("");
    }
  };

  const handleCindySignedOut = async (card: ProviderCard) => {
    const cardId = card.form.id;
    setAuthBusyId(cardId);
    setCardError(cardId, null);
    try {
      await reload();
      invalidateCatalog(cardId);
      useAcpQuotaStore.getState().markStale();
      if (card.form.originalName) {
        void useAcpQuotaStore.getState().refreshProvider(card.form.originalName);
      }
      setAuthNotice(cardId, "Signed out.");
    } finally {
      setAuthBusyId("");
    }
  };

  const deleteTarget = cards.find((card) => card.form.id === deleteTargetId);
  // Settings read again while its removal is asked may find it in use.
  const deleteBlocked = deleteTarget && config ? removeBlockedOf(config, deleteTarget) : null;

  const handleDeleteConfirm = () => {
    // `busy` mirrors the pane-level write lock; deleteCard re-checks it
    // synchronously, so a click that races the re-render still can't POST.
    if (deleteTargetId === null || deleting || busy || deleteBlocked !== null) return;
    const cardId = deleteTargetId;
    setDeleting(true);
    void (async () => {
      try {
        await deleteCard(cardId);
        useAcpQuotaStore.getState().markStale();
        // Gone: back to the list, never a page for nothing.
        if (selectedId === cardId) backToList();
      } catch (err) {
        const detail = err instanceof ProviderInUseApiError && err.references.length > 0
          ? `In use by ${err.references.join(", ")}. Change those first.`
          : errorText(err);
        setCardError(cardId, { message: "Couldn't remove this provider.", detail });
      } finally {
        setDeleting(false);
        setDeleteTargetId(null);
      }
    })();
  };

  // The page says loading and failed, once, for every pane.
  if (!config) return null;

  const totalModels = cards.reduce((sum, card) => sum + (card.baseline ? card.form.models.length : 0), 0);
  const selection: RailSelection = showAll ? { kind: "all" } : selected ? { kind: "provider", cardId: selected.form.id } : null;
  const rail = (
    <ProviderRail
      cards={cards}
      checks={checks}
      selection={selection}
      query={query}
      totalModels={totalModels}
      stacked={!split}
      locked={busy}
      navLocked={savingModels}
      onQueryChange={setQuery}
      onSelectAll={() => openKey(ALL_MODELS_PARAM)}
      onSelect={openProvider}
      onJumpToModel={openModel}
      onAdd={() => { if (!savingModels) setSetupOpen(true); }}
      onReorder={reorderGroup}
      checkOf={checkOf}
    />
  );
  const orderErrorLine = orderError ? (
    <InlineError detail={orderError.detail}>{orderError.message}</InlineError>
  ) : null;

  let detail: ReactNode = null;
  if (showAll) {
    detail = (
      <div className="flex min-w-0 flex-col gap-3">
        {split ? null : (
          <BackToList onBack={backToList} />
        )}
        <AllModelsPanel cards={cards} config={config} query={query} onOpenModel={openModel} />
      </div>
    );
  } else if (selected) {
    const isDraft = selected.baseline === null;
    const draftCheck = draftChecks[selected.form.id];
    const draftConnection = isDraft ? draftConnectionOf(selected.form) : "";
    const draftCheckMatches = isDraft && draftCheck?.connection === draftConnection;
    const draftCatalog = isDraft ? draftCatalogs[selected.form.id] : undefined;
    const check = isDraft
      ? (draftCheckMatches ? draftCheck : undefined)
      : checkOf(checks, selected);
    const tab: ProviderTab = selected.baseline && modelParam ? "models" : (tabs[selected.form.id] ?? (isDraft ? "connection" : "models"));
    const savesAndChecks = selected.form.type !== "codex" && selected.form.type !== "cindy";
    const footer = footerFor(selected);
    detail = (
      <ProviderPage
        key={selected.form.id}
        card={selected}
        footer={{
          ...footer,
          ...(savesAndChecks ? { saveLabel: "Save & check" } : {}),
          onDiscard: () => {
            const draft = selected.baseline === null;
            discardCard(selected.form.id);
            if (draft) backToList();
          }
        }}
        check={check}
        busy={busy}
        authBusy={
          authBusyId === selected.form.id
          || codexFlow.startingOwnerKey === selected.form.id
          || (busy && selected.baseline === null)
        }
        authNotice={authNotices[selected.form.id] ?? ""}
        codexSession={codexFlow.session?.ownerKey === selected.form.id ? codexFlow.session : null}
        canCodexAuth={Boolean(
          (selected.baseline === null && selected.form.type === "codex")
          || (
            selected.form.originalName
            && Object.hasOwn(config.models.providers, selected.form.originalName)
            && config.models.providers[selected.form.originalName]?.type === "codex"
          )
        )}
        canCindyAuth={Boolean(
          (selected.baseline === null && selected.form.type === "cindy")
          || (
            selected.form.originalName
            && Object.hasOwn(config.models.providers, selected.form.originalName)
            && config.models.providers[selected.form.originalName]?.type === "cindy"
          )
        )}
        models={
          <ProviderModels
            // Its panels belong to one provider: another starts with none open.
            key={selected.form.id}
            providerKey={selected.baseline ? selected.form.originalName : ""}
            providerLabel={selected.form.name.trim() || selected.form.originalName || "This provider"}
            providerType={selected.form.type}
            supportsQuota={providerFormSupportsQuota(selected.baseline ?? selected.form)}
            providerQuotaThreshold={
              parseProviderQuotaPausePercent((selected.baseline ?? selected.form).quotaPauseBelowPercent) ?? undefined
            }
            models={selected.form.models}
            config={config}
            catalog={
              selected.baseline
                ? (catalogs[selected.form.id] ?? LOADING_CATALOG)
                : (draftCatalog && draftCatalog.connection === draftConnection ? draftCatalog.catalog : UNSAVED_CATALOG)
            }
            locked={busy}
            pricing={pricing}
            openModel={selected.baseline ? modelParam : null}
            onOpenModelDone={dropModelParam}
            openPickerRequest={
              autoOpenPicker?.cardId === selected.form.id && (selected.baseline || autoOpenPicker.reason === "checked")
                ? autoOpenPicker
                : null
            }
            onOpenPickerDone={clearAutoOpenPicker}
            catalogVersion={catalogVersions[selected.form.id] ?? 0}
            onNeedCatalog={() => { if (selected.baseline) void ensureCatalog(selected); }}
            onRefreshCatalog={() => {
              if (selected.baseline) void refreshCatalog(selected);
              else void checkDraft(selected);
            }}
            onSaveModels={async (models) => {
              setSavingModels(true);
              try {
                await saveModels(selected.form.id, models);
              } finally {
                setSavingModels(false);
              }
            }}
          />
        }
        onBack={backToList}
        onCheck={() => {
          if (selected.baseline) runCheck(providerKey(selected.form), 0, connectionOf(selected.baseline));
          else void checkDraft(selected);
        }}
        onFormChange={(next) => updateForm(selected.form.id, next)}
        onCodexLogin={(mode) => void startCodexLogin(selected, mode)}
        onCodexCompleteCallback={(callbackUrl) => void codexFlow.submitCallback(callbackUrl)}
        onCodexCancelLogin={() => void codexFlow.cancel()}
        onCodexLogout={() => void logoutCodex(selected)}
        onCindyPrepareAuth={() => prepareCindyAuth(selected)}
        onCindyAuthenticated={() => handleCindyAuthenticated(selected)}
        onCindySignedOut={() => handleCindySignedOut(selected)}
        onRequestDelete={() => setDeleteTargetId(selected.form.id)}
        removeBlocked={removeBlockedOf(config, selected)}
        planSuggested={pricing?.planSuggested === true}
        stacked={!split}
        tab={tab}
        onTabChange={(next) => showTab(selected.form.id, next)}
        move={moveOf(selected)}
      />
    );
  } else if (split) {
    detail = (
      <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border-soft px-4 py-12 text-center">
        <p className="text-sm text-muted-foreground">No providers configured.</p>
        <p className="text-xs text-chrome">Agents can&apos;t run until at least one model is reachable.</p>
        <Button variant="outline" size="xs" onClick={() => setSetupOpen(true)}>
          <Plus className="size-3.5" />
          <span>Add provider</span>
        </Button>
      </div>
    );
  }

  return (
    <>
      <div ref={setRootEl} data-slot="providers-pane" data-layout={split ? "split" : "stacked"} className="flex min-w-0 flex-col gap-5">
        {orderErrorLine}
        {/* Keep `detail` at the same tree position across the 680px split/stacked
            breakpoint so resizing or rotating never unmounts open model editors. */}
        <div className={split ? "grid min-w-0 grid-cols-[220px_minmax(0,1fr)] items-start gap-4 @min-[54rem]:grid-cols-[252px_minmax(0,1fr)] @min-[54rem]:gap-5" : "flex min-w-0 flex-col"}>
          {split || !detail ? rail : null}
          {detail ? <div className="min-w-0">{detail}</div> : null}
        </div>
      </div>

      <ProviderSetupDialog open={setupOpen} onOpenChange={setSetupOpen} onSelect={addProvider} />

      <Dialog
        open={deleteTargetId !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTargetId(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Remove provider</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            Remove provider{" "}
            <span className="font-semibold text-foreground">
              {deleteTarget ? (deleteTarget.form.name.trim() || deleteTarget.form.originalName || "this provider") : "this provider"}
            </span>
            ? Model routes pointing at it will stop resolving.
          </DialogDescription>
          {/* Found in use since the menu was opened (settings read again). */}
          {deleteBlocked ? <RemoveBlocked>{deleteBlocked}</RemoveBlocked> : null}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={() => setDeleteTargetId(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={deleting || busy || deleteBlocked !== null}
              onClick={handleDeleteConfirm}
            >
              {deleting ? "Removing…" : "Remove"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** What uses a saved provider's models, when something does: it cannot be
 *  removed then. One not saved yet is used by nothing. */
function removeBlockedOf(config: SettingsConfigResponse, card: ProviderCard): string | null {
  if (!card.baseline) return null;
  const name = providerKey(card.form);
  const ids = card.baseline.models.map((model) => model.modelId.trim());
  return inUseLine(
    providerRoutingUses(config, name, ids),
    ids.some((id) => config.memory.embedding.model === `${name}/${id}`)
  );
}

/** What a saved provider's prices depend on, as one string. */
function pricingVersion(saved: ProviderCard["form"]): string {
  return JSON.stringify([connectionOf(saved), saved.billing, saved.models.map((model) => [model.modelId.trim(), model.price ?? null])]);
}

/** A card's check, when it is for the connection it has saved. */
function checkOf(checks: Record<string, ProviderCheckState>, card: ProviderCard): ProviderCheckState | undefined {
  return card.baseline ? checkFor(checks, providerKey(card.form), connectionOf(card.baseline)) : undefined;
}

/** Back from All models on a narrow screen. */
function BackToList({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      className="hit relative inline-flex min-h-8 items-center gap-1 self-start text-xs text-chrome transition-colors hover:text-foreground"
      onClick={onBack}
    >
      <ChevronLeft className="size-3.5" aria-hidden />
      Providers
    </button>
  );
}

/** What a check of a provider not saved yet was asked with: the connection
 *  a saved one's check goes by, and the key typed. */
function draftConnectionOf(form: ProviderForm): string {
  return `${connectionOf(form)}\n${form.apiKey.trim()}`;
}

function ProviderSetupDialog({
  open,
  onOpenChange,
  onSelect
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (templateId: ProviderSetupTemplateId) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Template cards are self-describing; no separate description element.
          Taller than a short phone: the title and × stay, the list scrolls
          (pt-1 and scroll-py-1 keep a card's focus ring inside the scroller). */}
      <DialogContent className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[640px]" aria-describedby={undefined}>
        <DialogHeader className="shrink-0 px-6 pt-6 pb-3">
          <DialogTitle>Add provider</DialogTitle>
        </DialogHeader>
        {/* The scroller and the grid are two boxes: a grid held to the
            scroller's height squeezes its rows to the cards' min height,
            and a wrapped description spills out of its card. */}
        <div data-slot="provider-templates" className="flex min-h-0 scroll-py-1 flex-col gap-4 overflow-y-auto overscroll-contain px-6 pt-1 pb-5">
          {([
            { group: "acp", templates: PROVIDER_SETUP_TEMPLATES.filter((template) => template.type === "acp") },
            { group: "api", templates: PROVIDER_SETUP_TEMPLATES.filter((template) => template.type !== "acp") }
          ] as const).map(({ group, templates }) => (
            <section key={group} className="flex flex-col gap-1.5">
              <h3 className="label-group text-chrome">{providerGroupLabel(group)}</h3>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {templates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    // flex-col, not the default: a stretched button centres its
                    // content vertically, so the cards with a one-line description
                    // sat 11px lower than their neighbours and no row of titles
                    // lined up.
                    // focus-visible: the dialog focuses the first card on open,
                    // and with a plain `focus` ring a pointer or a tap opened it
                    // looking already chosen.
                    className="flex min-h-[72px] flex-col items-start rounded-md border border-border-soft bg-panel p-3 text-left transition hover:border-ring hover:bg-sel focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/20"
                    onClick={() => onSelect(template.id)}
                  >
                    <div className="text-sm font-semibold text-foreground">{template.title}</div>
                    <div className="mt-0.5 text-xs leading-snug text-muted-foreground">
                      {template.detail}
                    </div>
                    {/* What it starts with, in words: the raw "openai/gpt-4.1-mini"
                        under a provider name the new card may not even get
                        ("openai-2" beside an existing one). */}
                    {template.defaultModelIds[0] && (
                      <div data-slot="template-models" className="mt-2 text-xs text-muted-foreground">
                        Starts with <span className="font-mono">{template.defaultModelIds[0]}</span>
                        {template.defaultModelIds.length > 1 && ` and ${template.defaultModelIds.length - 1} more`}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
