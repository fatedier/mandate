import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ChevronRight, Eye, Lightbulb, Plus } from "lucide-react";
import { InlineError } from "@/components/ViewState";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import { errorText } from "@shared/error-text";
import { AddModelsPanel, type ModelInUseInfo, type PickerAutoOpenReason } from "./AddModelsPanel";
import { EditModelPanel, type KindBlockedMap } from "./EditModelPanel";
import { ModelKindFilterBar } from "./ModelKindFilterBar";
import {
  countModelKinds,
  matchesModelKindFilter,
  resolveModelKindFilter,
  type ModelKindFilter
} from "./model-kind-filter";
import { inUseLine, modelAgentUses, modelRoutingUses, modelVendor, routingUseLabel, type RoutingUse } from "./provider-display";
import {
  formatContextWindowTag,
  parseContextWindowTokens,
  parseModelQuotaPausePercent,
  type ModelForm
} from "./provider-form";
import { fetchDecisionCalibration, resetDecisionCalibration } from "./settings-api";
import { ProviderMark } from "./ProviderMark";
import type { FooterError } from "./settings-config";
import {
  effectiveQuotaPauseBelowPercent,
  orderedProviderEntries,
  providerSupportsEmbedding,
  type ModelProtocol,
  type ProviderType,
  type SettingsConfigResponse
} from "@shared/settings";
import type {
  AcpProviderQuotaEntry,
  DecisionScreenCalibrationMap,
  DecisionScreenSecondLookAvailability,
  ProviderModelCatalogItem
} from "@shared/api-contracts";
import type { PriceMatchDto, ProviderPricingResponse } from "@shared/api/pricing";

/** `source` is the server's (live, builtin, configured), or the page's own
 *  before any list: loading, unsaved. */
export type ProviderCatalog = { models: ProviderModelCatalogItem[]; source: string };

const PROTOCOL_TAGS: Record<ModelProtocol, string> = {
  responses: "Responses",
  chat: "Chat Completions",
  messages: "Messages"
};

/**
 * A provider's Models tab: one row per model (a switch, its vendor's mark,
 * its id, what Routing and Memory use it for, then a decision model's tag, or
 * a chat model's protocol when not the default, image and reasoning). A row
 * opens its settings in place under it; Add models opens the provider's list
 * in place above the rows. Each of these is saved at once (`onSaveModels`):
 * a panel closes when its save lands and keeps the change when it fails.
 * Turning a model off removes it from the provider (Add models lists it
 * again); one in use cannot be: the row says what uses it. A model the
 * agents' routes or Memory use cannot become a decision model, said the same
 * way. A model with no price of its own that Automatic finds none for shows
 * the price it looks like, taken in one click. `openModel` opens a model's
 * settings by its id (a link from Activity or All models), once; a model the
 * provider no longer has opens Add models with it picked, and its settings
 * once it is added.
 */
export function ProviderModels({
  providerKey,
  providerLabel,
  providerType,
  supportsQuota = false,
  providerQuotaThreshold,
  models,
  config,
  catalog,
  locked,
  pricing = null,
  openModel = null,
  onOpenModelDone,
  openPickerRequest = null,
  onOpenPickerDone,
  catalogVersion = 0,
  onNeedCatalog,
  onRefreshCatalog,
  onSaveModels
}: {
  /** The saved provider's immutable id (empty while the provider is an unsaved draft). */
  providerKey: string;
  /** User-facing display name shown in dialog copy; defaults to `providerKey`. */
  providerLabel?: string;
  providerType: ProviderType;
  /** Whether this provider supports live subscription quota lookup (`agy`, `codex`, `grok`, `cindy`). */
  supportsQuota?: boolean;
  /** Provider-level default low-quota auto-pause threshold (`1..99`), when configured. */
  providerQuotaThreshold?: number;
  models: ModelForm[];
  config: SettingsConfigResponse;
  catalog: ProviderCatalog;
  /** Another write is on its way: nothing here saves until it lands. */
  locked: boolean;
  /** What Automatic finds for each saved model, when read. */
  pricing?: ProviderPricingResponse | null;
  /** A model id whose dialog opens once its row is here. */
  openModel?: string | null;
  /** `openModel` was handled: opened, or named no model here. */
  onOpenModelDone?: () => void;
  /** One-shot request to open the model picker when the provider still has 0 models. */
  openPickerRequest?: { seq: number; reason: PickerAutoOpenReason } | null;
  /** `openPickerRequest` was handled. */
  onOpenPickerDone?: () => void;
  /** Incremented when the parent invalidates this provider's catalog so an open dialog reloads. */
  catalogVersion?: number;
  /** Called when a dialog that displays the provider's model catalog opens. */
  onNeedCatalog?: () => void;
  onRefreshCatalog: () => void;
  /** Saves the provider's models as given; rejects when the save fails. */
  onSaveModels: (models: ModelForm[]) => Promise<void>;
}) {
  const quotaEntry = useAcpQuotaStore((s) => (supportsQuota && providerKey ? s.byProvider[providerKey] : undefined));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [savingEditId, setSavingEditId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{ id: string; seq: number } | null>(null);
  const lastScrolledSeqRef = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [savingAdd, setSavingAdd] = useState(false);
  const [pickerAutoReason, setPickerAutoReason] = useState<PickerAutoOpenReason | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [decisionCalibration, setDecisionCalibration] = useState<DecisionScreenCalibrationMap>({});
  const [serverSecondLook, setServerSecondLook] = useState<DecisionScreenSecondLookAvailability | null>(null);
  const hasDecisionModels = models.some((model) => model.kind === "decision");
  const hasSecondLook = serverSecondLook ?? deriveSecondLookAvailability(config);

  useEffect(() => {
    if (!hasDecisionModels || !providerKey) return;
    let active = true;
    void fetchDecisionCalibration()
      .then((next) => {
        if (!active) return;
        setDecisionCalibration(next.models);
        setServerSecondLook(next.secondLook);
      })
      .catch(() => { /* Best-effort calibration status; derived fallback still renders. */ });
    return () => { active = false; };
  }, [hasDecisionModels, providerKey, editingId, config]);

  const handleResetCalibration = async (modelId: string) => {
    const next = await resetDecisionCalibration(modelId);
    setDecisionCalibration(next.models);
    setServerSecondLook(next.secondLook);
  };
  const [removeError, setRemoveError] = useState<FooterError | null>(null);
  // The model whose switch was pressed while something uses it: the row says what.
  const [blockedId, setBlockedId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<ModelKindFilter>("all");
  const editing = models.find((model) => model.id === editingId) ?? null;
  const providerName = providerLabel?.trim() || providerKey || "This provider";
  const refOf = (model: ModelForm) => `${providerKey}/${model.modelId.trim()}`;

  // Opened while rendering, once per link: the link is then forgotten.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  // A linked model being added: its dialog opens once its row is here.
  const [openWhenAdded, setOpenWhenAdded] = useState<string | null>(null);
  if (openModel !== openedFor) {
    setOpenedFor(openModel);
    const named = openModel === null ? undefined : models.find((model) => model.modelId.trim() === openModel);
    // A new link replaces whatever the last one opened: one dialog at a time.
    if (named) {
      setAdding(false);
      setPickerAutoReason(null);
      setConfirmingClear(false);
      setOpenWhenAdded(null);
      if (!matchesModelKindFilter(named.kind, resolveModelKindFilter(kindFilter, countModelKinds(models)))) {
        setKindFilter("all");
      }
      setEditingId(named.id);
      setScrollTarget((prev) => ({ id: named.id, seq: (prev?.seq ?? 0) + 1 }));
    } else if (openModel !== null) {
      setEditingId(null);
      setPickerAutoReason(null);
      setConfirmingClear(false);
      setOpenWhenAdded(openModel);
      setAdding(true);
    }
  }
  if (openWhenAdded !== null && !adding) {
    const added = models.find((model) => model.modelId.trim() === openWhenAdded);
    setOpenWhenAdded(null);
    if (added) {
      if (!matchesModelKindFilter(added.kind, resolveModelKindFilter(kindFilter, countModelKinds(models)))) {
        setKindFilter("all");
      }
      setEditingId(added.id);
      setScrollTarget((prev) => ({ id: added.id, seq: (prev?.seq ?? 0) + 1 }));
    }
  }
  useEffect(() => {
    if (openModel !== null) onOpenModelDone?.();
  }, [openModel, onOpenModelDone]);

  useEffect(() => {
    if (!scrollTarget || scrollTarget.seq === lastScrolledSeqRef.current) return;
    const target = models.find((item) => item.id === scrollTarget.id);
    if (!target) {
      lastScrolledSeqRef.current = scrollTarget.seq;
      return;
    }
    const scrollToTarget = () => {
      lastScrolledSeqRef.current = scrollTarget.seq;
      const rows = rootRef.current?.querySelectorAll<HTMLElement>("[data-model-row]");
      const rowEl = rows ? Array.from(rows).find((el) => el.dataset.modelRow === target.modelId) : null;
      rowEl?.scrollIntoView?.({ block: "nearest" });
    };
    const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(scrollToTarget) : null;
    if (frame === null) scrollToTarget();
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    };
  }, [scrollTarget, models]);

  const [handledPickerSeq, setHandledPickerSeq] = useState(0);
  if (openPickerRequest && openPickerRequest.seq !== handledPickerSeq) {
    setHandledPickerSeq(openPickerRequest.seq);
    if (models.length === 0 && editing === null && openModel === null) {
      setConfirmingClear(false);
      setPickerAutoReason(openPickerRequest.reason);
      setAdding(true);
    }
  }
  useEffect(() => {
    if (openPickerRequest) onOpenPickerDone?.();
  }, [openPickerRequest, onOpenPickerDone]);

  const requestCatalog = useEffectEvent(() => {
    onNeedCatalog?.();
  });
  const catalogDialogOpen = adding || editing !== null;
  useEffect(() => {
    if (catalogDialogOpen) requestCatalog();
  }, [catalogDialogOpen, providerKey, catalogVersion]);

  const modelRows = models.map((model) => {
    const uses = providerKey ? modelRoutingUses(config, refOf(model)) : [];
    const embeddings = Boolean(providerKey && isMemoryEmbeddingModel(config, providerKey, model.modelId.trim()));
    const removeBlocked = inUseLine(uses, embeddings);
    return { model, uses, embeddings, removeBlocked };
  });
  const inUseById = new Map<string, ModelInUseInfo>();
  for (const row of modelRows) {
    if (!row.removeBlocked) continue;
    const tags = [
      ...row.uses.map((use) => routingUseLabel(use, "tag")),
      ...(row.embeddings ? ["Memory"] : [])
    ];
    inUseById.set(row.model.modelId.trim(), { label: tags.join(", "), reason: row.removeBlocked });
  }
  const unusedCount = modelRows.filter((row) => row.removeBlocked === null).length;
  const inUseCount = models.length - unusedCount;
  const kindCounts = countModelKinds(models);
  const activeKindFilter = resolveModelKindFilter(kindFilter, kindCounts);
  const showKindFilterBar = kindCounts.decision > 0 || kindCounts.embedding > 0;

  const save = async (next: ModelForm[]) => {
    await onSaveModels(next);
    setRemoveError(null);
  };
  const toggleEnabled = async (model: ModelForm, nextEnabled: boolean) => {
    setTogglingId(model.id);
    try {
      await save(
        models.map((item) => {
          if (item.id !== model.id) return item;
          if (nextEnabled) {
            const { enabled: _removed, ...rest } = item;
            return rest;
          }
          return { ...item, enabled: false };
        })
      );
    } catch (err) {
      setRemoveError({
        message: `Couldn't ${nextEnabled ? "enable" : "disable"} ${model.modelId || "unnamed"}.`,
        detail: errorText(err)
      });
    } finally {
      setTogglingId(null);
    }
  };
  const remove = async (model: ModelForm) => {
    setRemovingId(model.id);
    try {
      await save(models.filter((item) => item.id !== model.id));
      setEditingId((current) => (current === model.id ? null : current));
    } finally {
      setRemovingId(null);
    }
  };
  const clearUnused = async () => {
    if (clearing || locked) return;
    const kept = modelRows.filter((row) => row.removeBlocked !== null).map((row) => row.model);
    if (kept.length === models.length) {
      setConfirmingClear(false);
      return;
    }
    setClearing(true);
    try {
      await save(kept);
      setConfirmingClear(false);
    } catch (err) {
      setRemoveError({ message: "Couldn't clear unused models.", detail: errorText(err) });
    } finally {
      setClearing(false);
    }
  };
  const takePrice = async (model: ModelForm, suggestion: PriceMatchDto) => {
    try {
      await save(models.map((item) => (item.id === model.id ? { ...item, price: { as: suggestion.ref } } : item)));
    } catch (err) {
      setRemoveError({ message: "Couldn't save.", detail: errorText(err) });
    }
  };
  const openManage = () => {
    if (savingAdd) return;
    setConfirmingClear(false);
    setPickerAutoReason(null);
    setAdding(true);
  };

  const closeAdding = () => {
    if (savingAdd) return;
    setAdding(false);
    setPickerAutoReason(null);
  };

  const handleSaveAdd = async (next: ModelForm[]) => {
    setSavingAdd(true);
    try {
      await save(next);
      setConfirmingClear(false);
      setAdding(false);
      setPickerAutoReason(null);
    } finally {
      setSavingAdd(false);
    }
  };

  return (
    <div ref={rootRef} data-slot="provider-models" className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border-soft px-3.5 py-2">
        {showKindFilterBar ? <ModelKindFilterBar counts={kindCounts} value={activeKindFilter} onChange={setKindFilter} /> : null}
        <div className="flex-1" />
        {unusedCount > 1 ? (
          <Button
            variant="soft-destructive"
            size="xs"
            disabled={locked || clearing || togglingId !== null || removingId !== null || savingEditId !== null}
            onClick={() => {
              setRemoveError(null);
              setConfirmingClear((prev) => !prev);
            }}
          >
            Clear unused
          </Button>
        ) : null}
        <Button
          variant={adding ? "default" : "secondary"}
          size="xs"
          disabled={savingAdd}
          aria-expanded={adding}
          onClick={() => (adding ? closeAdding() : openManage())}
        >
          <Plus className="size-3.5" />
          <span>Add models</span>
        </Button>
      </div>
      {removeError ? <InlineError detail={removeError.detail} className="px-3.5 pt-3">{removeError.message}</InlineError> : null}
      {confirmingClear && unusedCount > 0 ? (
        <div
          data-slot="clear-unused-confirm"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft bg-muted/40 px-3.5 py-2.5 text-xs"
        >
          <span className="text-foreground">
            Remove <strong className="font-semibold">{unusedCount}</strong> unused {unusedCount === 1 ? "model" : "models"}?
            {inUseCount > 0 ? (
              <span className="text-muted-foreground"> ({inUseCount} in use will stay.)</span>
            ) : null}
          </span>
          <div className="flex items-center gap-1.5">
            <Button variant="outline" size="xs" disabled={clearing} onClick={() => setConfirmingClear(false)}>
              Cancel
            </Button>
            <Button variant="destructive" size="xs" disabled={locked || clearing} onClick={() => void clearUnused()}>
              {clearing ? "Removing…" : `Remove ${unusedCount}`}
            </Button>
          </div>
        </div>
      ) : null}
      {adding ? (
        <AddModelsPanel
          providerName={providerName}
          providerType={providerType}
          catalog={catalog}
          existingModels={models}
          inUseById={inUseById}
          locked={locked}
          autoOpenReason={pickerAutoReason}
          initialIds={openWhenAdded ? [openWhenAdded] : undefined}
          onRefresh={onRefreshCatalog}
          onCancel={closeAdding}
          onSave={handleSaveAdd}
        />
      ) : null}
      {models.length === 0 ? (
        <div className="px-3.5 py-3">
          <div
            data-slot="no-models-banner"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-status-review/35 bg-status-review/10 px-3.5 py-2.5 text-xs"
          >
            <p className="min-w-0 flex-1 text-status-review">
              No models yet. Add one to use this provider.
            </p>
            <Button size="xs" onClick={openManage}>
              Select models
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col">
          {(() => {
            let visibleIndex = 0;
            return modelRows.map(({ model, removeBlocked }) => {
              const visible = matchesModelKindFilter(model.kind, activeKindFilter);
              if (!visible) return null;
              const open = editingId === model.id;
              const divider = visibleIndex++ > 0;
              const suggestion = priceSuggestion(pricing, model);
              return (
                <div
                  key={model.id}
                  className={cn(divider && "border-t border-border-soft")}
                >
                  {blockedId === model.id && removeBlocked ? (
                    <p data-slot="model-in-use" role="status" className="bg-status-input/10 px-3.5 py-2 text-2xs text-status-input-fg">
                      {removeBlocked}
                    </p>
                  ) : null}
                  <ModelRow
                    model={model}
                    providerType={providerType}
                    supportsQuota={supportsQuota}
                    providerQuotaThreshold={providerQuotaThreshold}
                    quotaEntry={quotaEntry}
                    open={open}
                    toggleOff={locked || togglingId !== null || removingId !== null || clearing || savingEditId !== null}
                    onToggleEdit={() => {
                      if (savingEditId !== null || removingId !== null) return;
                      setBlockedId(null);
                      setEditingId(open ? null : model.id);
                    }}
                    onToggle={(nextEnabled) => {
                      if (!nextEnabled && removeBlocked) {
                        setBlockedId(model.id);
                        return;
                      }
                      setBlockedId(null);
                      void toggleEnabled(model, nextEnabled);
                    }}
                  />
                  {/* Lined up with the model's id: past the switch, an 18px mark, a 10px gap.
                      Hidden while the model editor is open so its quick save cannot race with the editor's draft. */}
                  {suggestion && !open ? (
                    <p data-price-suggestion={model.modelId} className="flex flex-wrap items-center gap-2 pb-2 pl-[82px] pr-3.5 text-2xs text-chrome">
                      <span>Looks like {suggestion.label}.</span>
                      <Button variant="outline" size="xs" disabled={locked} onClick={() => void takePrice(model, suggestion)}>Use its price</Button>
                    </p>
                  ) : null}
                </div>
              );
            });
          })()}
        </div>
      )}
      {editing ? (() => {
        const editingRow = modelRows.find((row) => row.model.id === editing.id);
        const catalogItem = catalog.models.find((item) => item.id === editing.modelId);
        const uses = editingRow?.uses ?? [];
        const embeddings = editingRow?.embeddings ?? false;
        const removeBlocked = editingRow?.removeBlocked ?? null;
        return (
          <EditModelPanel
            model={editing}
            providerType={providerType}
            providerName={providerKey}
            providerLabel={providerName}
            supportsQuota={supportsQuota}
            providerQuotaThreshold={providerQuotaThreshold}
            quotaEntry={quotaEntry}
            declared={catalogItem?.declared}
            detectedProtocol={catalogItem?.protocol}
            suggestedContextWindow={catalogItem?.contextWindowTokens}
            globalCompressionThreshold={config.agent.compressionThresholdTokens}
            decisionCalibration={editing.kind === "decision" ? (decisionCalibration[refOf(editing)] ?? null) : null}
            hasSecondLook={hasSecondLook}
            onResetCalibration={providerKey ? () => handleResetCalibration(refOf(editing)) : undefined}
            usedBy={[
              ...uses.map((use) => routingUseLabel(use, "tag")),
              ...(embeddings ? ["Memory"] : [])
            ]}
            removeBlocked={removeBlocked}
            onRemove={() => remove(editing)}
            kindBlocked={providerKey ? kindBlockedFor(config, providerKey, editing, refOf(editing)) : null}
            locked={locked || togglingId !== null || removingId !== null}
            onCancel={() => setEditingId(null)}
            onSave={async (next) => {
              setSavingEditId(next.id);
              try {
                // Preserve the row switch's live `enabled` state when saving editor fields.
                await save(
                  models.map((item) => {
                    if (item.id !== next.id) return item;
                    const { enabled: _ignored, ...restNext } = next;
                    return item.enabled === false ? { ...restNext, enabled: false } : restNext;
                  })
                );
                setEditingId((current) => (current === next.id ? null : current));
              } finally {
                setSavingEditId((current) => (current === next.id ? null : current));
              }
            }}
          />
        );
      })() : null}
    </div>
  );
}

/** Matches both explicit `provider/model` Memory embedding refs and legacy
 *  bare model IDs resolved to the first embedding-capable provider. */
function isMemoryEmbeddingModel(config: SettingsConfigResponse, providerKey: string, modelId: string): boolean {
  const configured = config.memory.embedding.model.trim();
  if (!configured || !modelId) return false;
  if (configured === `${providerKey}/${modelId}`) return true;
  if (configured.includes("/") || configured !== modelId) return false;
  const first = orderedProviderEntries(config.models.providers, config.models.providerOrder).find(([, provider]) =>
    providerSupportsEmbedding(provider.type)
  );
  return first?.[0] === providerKey;
}

/** Per-target-kind guard for the model's settings:
 *  - Routing (agent/default/judgement) blocks switching to decision or embedding.
 *  - Decision model slot blocks switching to embedding (going back to chat stays allowed).
 *  - Memory embeddings blocks switching to decision, and blocks switching an
 *    already-marked embedding model away from embedding (legacy chat-marked
 *    models used by Memory stay allowed to switch chat -> embedding). */
function kindBlockedFor(config: SettingsConfigResponse, providerKey: string, model: ModelForm, ref: string): KindBlockedMap | null {
  const agentUses = modelAgentUses(config, ref);
  const decisionUsed = config.agent.decisionModel?.model === ref;
  const memoryUsed = isMemoryEmbeddingModel(config, providerKey, model.modelId.trim());
  const blocked: KindBlockedMap = {};
  if (model.kind === "embedding" && memoryUsed) {
    const reason = inUseLine([], true);
    if (reason) blocked.chat = reason;
  }
  const decisionReason = inUseLine(agentUses, memoryUsed);
  if (decisionReason) blocked.decision = decisionReason;
  const embeddingUses: RoutingUse[] = decisionUsed ? [...agentUses, "decision"] : agentUses;
  const embeddingReason = inUseLine(embeddingUses, false);
  if (embeddingReason) blocked.embedding = embeddingReason;
  return Object.keys(blocked).length > 0 ? blocked : null;
}

/** The price a model looks like, when it has no price of its own and
 *  Automatic finds none. Skipped for embedding models (not metered in Activity). */
function priceSuggestion(pricing: ProviderPricingResponse | null, model: ModelForm): PriceMatchDto | null {
  if (!pricing || model.price || model.kind === "embedding") return null;
  const id = model.modelId.trim();
  const match = Object.hasOwn(pricing.models, id) ? pricing.models[id] : undefined;
  return match && match.found === null ? match.suggestion : null;
}

function ModelRow({ model, providerType, supportsQuota, providerQuotaThreshold, quotaEntry, open, toggleOff, onToggleEdit, onToggle }: {
  model: ModelForm;
  providerType: ProviderType;
  supportsQuota: boolean;
  providerQuotaThreshold?: number;
  quotaEntry?: AcpProviderQuotaEntry;
  /** Its settings are open under it. */
  open: boolean;
  /** A write is on its way. */
  toggleOff: boolean;
  onToggleEdit: () => void;
  onToggle: (nextEnabled: boolean) => void;
}) {
  const id = model.modelId || "unnamed";
  const enabled = model.enabled !== false;
  const decision = model.kind === "decision";
  const embedding = model.kind === "embedding";
  const nonChat = decision || embedding;
  const contextWindow = !nonChat && providerType !== "acp" ? parseContextWindowTokens(model.contextWindowTokens) : null;
  const showProtocolTag = !nonChat && (
    (providerType === "custom" && model.protocol !== "responses")
    || providerType === "cindy"
  );
  const effQuota = supportsQuota
    ? effectiveQuotaPauseBelowPercent(providerQuotaThreshold, parseModelQuotaPausePercent(model.quotaPauseBelowPercent) ?? undefined)
    : { threshold: null, source: "none" as const };
  const lowestBucket = quotaEntry?.status === "ok"
    ? quotaEntry.buckets.reduce<(typeof quotaEntry.buckets)[number] | null>(
        (min, b) => (!min || b.remainingPercent < min.remainingPercent ? b : min),
        null
      )
    : null;
  const quotaPaused = effQuota.threshold !== null && lowestBucket !== null && lowestBucket.remainingPercent < effQuota.threshold;
  return (
    <div
      data-model-row={model.modelId}
      data-disabled={!enabled ? "true" : undefined}
      className="flex min-h-10 items-center pointer-coarse:min-h-[46px]"
    >
      {/* Dedicated switch hit zone keeps taps around the toggle from opening
          the row editor on phones while Switch's `hit` pseudo-element fills
          the 44×44 touch area inside it. */}
      <div
        data-slot="model-switch-zone"
        className="relative z-[1] flex shrink-0 items-center justify-center self-stretch pl-3.5 pr-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-12 pointer-coarse:pl-3 pointer-coarse:pr-2"
      >
        <Switch
          checked={enabled}
          disabled={toggleOff}
          aria-label={enabled ? `Disable ${id}` : `Enable ${id}`}
          onCheckedChange={onToggle}
          className="shrink-0"
        />
      </div>
      {/* Named by what it shows, tags included: a label of its own would
          hide them from a screen reader. */}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cn(
          "group flex min-w-0 flex-1 items-center gap-2.5 self-stretch py-1.5 pl-2 pr-3.5 text-left transition-colors hover:bg-sel",
          !enabled && "opacity-60 hover:opacity-85"
        )}
        onClick={onToggleEdit}
      >
        <span className="sr-only">Edit </span>
        <ProviderMark letter={modelVendor(model.modelId, providerType).letter} size="sm" />
        {/* Narrow (a phone), the id keeps its own line and attributes wrap
            under it so a long protocol/window combo never hides the id. */}
        <span className="flex min-w-0 flex-1 items-center gap-2.5 @max-[34rem]:flex-col @max-[34rem]:items-start @max-[34rem]:gap-1">
          <span className="min-w-0 flex-1 truncate font-mono text-xs @max-[34rem]:w-full">{id}</span>
          <span className="flex shrink-0 items-center gap-1.5 @max-[34rem]:flex-wrap">
            {/* Non-chat models do not chat: they have no protocol, image
                input or reasoning to show. */}
            {decision ? <Tag>Decision</Tag> : null}
            {embedding ? <Tag accent>Embedding</Tag> : null}
            {showProtocolTag ? <Tag>{PROTOCOL_TAGS[model.protocol as ModelProtocol]}</Tag> : null}
            {contextWindow !== null ? (
              <Tag title={`Context window: ${contextWindow.toLocaleString("en-US")} tokens`}>
                {formatContextWindowTag(contextWindow)}
              </Tag>
            ) : null}
            {quotaPaused && lowestBucket && effQuota.threshold !== null ? (
              <Tag
                warn
                title={`Auto-paused: ${lowestBucket.name} ${lowestBucket.remainingPercent}% < ${effQuota.threshold}%`}
              >
                {`Paused (${lowestBucket.remainingPercent}%)`}
              </Tag>
            ) : effQuota.source === "model" && effQuota.threshold !== null ? (
              <Tag accent title={`Auto-pause below ${effQuota.threshold}% (model override)`}>
                {`<${effQuota.threshold}%`}
              </Tag>
            ) : effQuota.source === "off" && providerQuotaThreshold !== undefined ? (
              <Tag title={`Never auto-pause (overrides account ${providerQuotaThreshold}% default)`}>
                No quota limit
              </Tag>
            ) : null}
            {nonChat ? null : (
              <span className="flex shrink-0 items-center gap-1.5 pr-1 text-chrome">
                {model.input.includes("image") ? (
                  <span role="img" aria-label="Image input" title="Image input"><Eye className="size-3" aria-hidden /></span>
                ) : null}
                {model.supportsReasoning ? (
                  <span role="img" aria-label="Reasoning" title="Reasoning"><Lightbulb className="size-3" aria-hidden /></span>
                ) : null}
              </span>
            )}
          </span>
        </span>
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint transition-colors group-hover:text-foreground" />
      </button>
    </div>
  );
}

function isUsableNativeChatRef(config: SettingsConfigResponse, ref: string | undefined): boolean {
  const trimmed = ref?.trim() ?? "";
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return false;
  const providerId = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  if (!modelId) return false;
  const provider = config.models?.providers?.[providerId];
  if (!provider || provider.type === "acp") return false;
  const model = provider.models.find((item) => item.id === modelId);
  return !model?.kind;
}

/** Client-side fallback matching `monitorCheckSecondLookChain` and
 *  `toolReviewSecondLookChain` until `/api/settings/decision-calibration` responds. */
function deriveSecondLookAvailability(config: SettingsConfigResponse): DecisionScreenSecondLookAvailability {
  const agent = config.agent;
  if (!agent) return { monitorCheck: false, toolReview: false };
  const explicitJudgementRefs = [
    agent.judgementLlmModel?.model,
    ...(agent.judgementLlmModelFallbacks ?? []).map((item) => item.model)
  ].filter((ref): ref is string => Boolean(ref?.trim()));
  const fastSourceRefs = agent.fastModel?.model || (agent.fastModelFallbacks?.length ?? 0) > 0
    ? [agent.fastModel?.model, ...(agent.fastModelFallbacks ?? []).map((item) => item.model)]
    : [config.models?.default?.model, ...(config.models?.default?.modelFallbacks ?? []).map((item) => item.model)];
  const judgementLlmRefs = explicitJudgementRefs.length > 0
    ? explicitJudgementRefs
    : agent.judgementLlmFollowFast
      ? fastSourceRefs
      : [];
  const hasJudgementLlm = judgementLlmRefs.some((ref) => isUsableNativeChatRef(config, ref));
  const hasQuickJudgement = Boolean(agent.decisionModel?.model?.trim()) || hasJudgementLlm;
  const hasNativeFast = fastSourceRefs.some((ref) => isUsableNativeChatRef(config, ref));
  return {
    monitorCheck: hasQuickJudgement && (hasJudgementLlm || hasNativeFast),
    toolReview: hasJudgementLlm
  };
}

/** Under a Remove that is off: what uses the thing, in full contrast (the
 *  item itself is dimmed), lined up with the item's words. Shared by the
 *  provider page's menu. */
export function RemoveBlocked({ children }: { children: string }) {
  return <p data-slot="remove-blocked" className="max-w-64 px-2 pb-1.5 pl-8 text-2xs leading-snug text-chrome">{children}</p>;
}

function Tag({ accent, warn, title, children }: { accent?: boolean; warn?: boolean; title?: string; children: string }) {
  return (
    <span
      title={title}
      className={cn(
        "shrink-0 rounded px-1.5 py-px text-2xs tabular-nums",
        warn
          ? "border border-amber/35 bg-amber/15 text-meter-warn-fg"
          : accent
            ? "bg-status-review/15 text-status-review"
            : "bg-sel text-muted-foreground"
      )}
    >
      {children}
    </span>
  );
}
