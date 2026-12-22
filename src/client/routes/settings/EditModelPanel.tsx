import { useEffect, useRef, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import { InlineError } from "@/components/ViewState";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type {
  AcpProviderQuotaEntry,
  DecisionScreenCalibrationModelDto,
  DecisionScreenCalibrationTaskDto,
  DecisionScreenSecondLookAvailability,
  ProviderModelCatalogItem
} from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import {
  DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
  DEFAULT_MODEL_INPUTS,
  MODEL_CONTEXT_WINDOW_COMPACTION_RATIO,
  effectiveCompressionThresholdTokens,
  effectiveQuotaPauseBelowPercent,
  providerSupportsDecision,
  providerSupportsEmbedding
} from "@shared/settings";
import { PriceField } from "./PriceField";
import { ProviderMark } from "./ProviderMark";
import { modelVendor } from "./provider-display";
import {
  contextWindowError,
  parseContextWindowTokens,
  parseModelQuotaPausePercent,
  parseProviderQuotaPausePercent,
  providerQuotaPauseError,
  serializeModelForm,
  setModelInput,
  type ModelForm,
  type ModelProtocolChoice
} from "./provider-form";
import type { FooterError } from "./settings-config";
import { TextField } from "./settings-fields";
import { usePriceMatch } from "./usePricing";
import type { ModelProtocol, ProviderType } from "@shared/settings";

export type KindBlockedMap = Partial<Record<ModelForm["kind"], string>>;

const ALL_KINDS: ReadonlyArray<{ value: ModelForm["kind"]; label: string }> = [
  { value: "chat", label: "Chat model" },
  { value: "decision", label: "Decision model" },
  { value: "embedding", label: "Embedding model" }
];

const DECISION_HELP = "Used for Decisions API only (not chat).";
const EMBEDDING_HELP = "Used for Memory embeddings only (not chat).";

const OPTION_CLASS =
  "flex h-auto min-w-0 flex-col items-start gap-0.5 rounded-md border border-border-soft px-3 py-2 text-left hover:bg-sel data-[state=on]:border-status-review/70 data-[state=on]:bg-status-review/10";

const PROTOCOLS: ReadonlyArray<{ value: ModelProtocol; label: string; detail: string }> = [
  { value: "responses", label: "Responses", detail: "OpenAI's current API" },
  { value: "chat", label: "Chat Completions", detail: "OpenAI's classic API" },
  { value: "messages", label: "Messages", detail: "Anthropic's API" }
];

const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  responses: "Responses",
  chat: "Chat Completions",
  messages: "Messages"
};

/**
 * One model's settings, edited as a draft in a centered modal dialog with a
 * sticky header and footer: its kind and protocol (`openai-compatible` and
 * `cindy` chat models), image input and reasoning; non-chat models omit
 * protocol and capabilities. Save saves the draft and keeps the dialog open
 * until it lands: a save that fails says why and keeps the draft. Save is off
 * until the draft differs; Cancel saves nothing.
 */
export function EditModelPanel({
  model,
  providerType,
  providerName,
  providerLabel,
  supportsQuota = false,
  providerQuotaThreshold,
  quotaEntry,
  declared,
  detectedProtocol,
  suggestedContextWindow,
  globalCompressionThreshold = DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
  decisionCalibration = null,
  hasSecondLook = { monitorCheck: true, toolReview: true },
  onResetCalibration,
  usedBy,
  removeBlocked = null,
  onRemove,
  kindBlocked = null,
  locked,
  onCancel,
  onSave
}: {
  model: ModelForm;
  providerType: ProviderType;
  /** Stable provider id used for pricing API lookups. */
  providerName: string;
  /** User-facing provider display name shown in copy; defaults to `providerName`. */
  providerLabel?: string;
  /** Whether the owning provider supports live subscription quota lookup. */
  supportsQuota?: boolean;
  /** Provider-level default low-quota auto-pause threshold (`1..99`), when configured. */
  providerQuotaThreshold?: number;
  /** Latest known quota snapshot for the owning provider. */
  quotaEntry?: AcpProviderQuotaEntry;
  /** What the provider's own model list declares for this model. */
  declared: ProviderModelCatalogItem["declared"];
  /** Default protocol reported by the provider's model list (e.g. Cindy). */
  detectedProtocol?: ModelProtocol;
  /** Optional context window reported by the provider's live model list. */
  suggestedContextWindow?: number;
  /** Global compaction threshold ceiling used to preview effective compaction. */
  globalCompressionThreshold?: number;
  /** Live auto screen-threshold calibration state for this decision model. */
  decisionCalibration?: DecisionScreenCalibrationModelDto | null;
  /** Whether each two-stage screen has a usable native-chat second-look model. */
  hasSecondLook?: DecisionScreenSecondLookAvailability;
  /** Clears auto screen calibration observations for this decision model. */
  onResetCalibration?: (modelId: string) => Promise<void>;
  /** Routing / Memory labels currently referencing this model. */
  usedBy?: readonly string[];
  /** Reason the model cannot be removed, or null when removable. */
  removeBlocked?: string | null;
  /** Explicitly removes this model from the provider; rejects on failure. */
  onRemove?: () => Promise<void>;
  /** What blocks switching this model to another kind (string blocks switching
   *  away from chat; a per-kind map blocks only the named target kinds). */
  kindBlocked?: string | KindBlockedMap | null;
  /** Another write is on its way: Save waits for it. */
  locked: boolean;
  onCancel: () => void;
  /** Saves the model and closes the panel; rejects when the save fails. */
  onSave: (next: ModelForm) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const save = async (next: ModelForm) => {
    setSaving(true);
    try {
      await onSave(next);
    } finally {
      setSaving(false);
    }
  };
  const remove = onRemove
    ? async () => {
        setRemoving(true);
        try {
          await onRemove();
        } finally {
          setRemoving(false);
        }
      }
    : undefined;
  return (
    // Mounted per opening: each one starts from the model as it is.
    <EditModelBody
      key={model.id}
      model={model}
      providerType={providerType}
      providerName={providerName}
      providerLabel={providerLabel ?? providerName}
      supportsQuota={supportsQuota}
      providerQuotaThreshold={providerQuotaThreshold}
      quotaEntry={quotaEntry}
      declared={declared}
      detectedProtocol={detectedProtocol}
      suggestedContextWindow={suggestedContextWindow}
      globalCompressionThreshold={globalCompressionThreshold}
      decisionCalibration={decisionCalibration}
      hasSecondLook={hasSecondLook}
      onResetCalibration={onResetCalibration}
      usedBy={usedBy}
      removeBlocked={removeBlocked}
      onRemove={remove}
      kindBlocked={kindBlocked}
      saving={saving}
      removing={removing}
      locked={locked}
      onCancel={onCancel}
      onSave={save}
    />
  );
}

function EditModelBody({
  model,
  providerType,
  providerName,
  providerLabel,
  supportsQuota,
  providerQuotaThreshold,
  quotaEntry,
  declared,
  detectedProtocol,
  suggestedContextWindow,
  globalCompressionThreshold,
  decisionCalibration,
  hasSecondLook,
  onResetCalibration,
  usedBy,
  removeBlocked,
  onRemove,
  kindBlocked,
  saving,
  removing,
  locked,
  onCancel,
  onSave
}: {
  model: ModelForm;
  providerType: ProviderType;
  providerName: string;
  providerLabel: string;
  supportsQuota: boolean;
  providerQuotaThreshold?: number;
  quotaEntry?: AcpProviderQuotaEntry;
  declared: ProviderModelCatalogItem["declared"];
  detectedProtocol?: ModelProtocol;
  suggestedContextWindow?: number;
  globalCompressionThreshold: number;
  decisionCalibration: DecisionScreenCalibrationModelDto | null;
  hasSecondLook: DecisionScreenSecondLookAvailability;
  onResetCalibration?: (modelId: string) => Promise<void>;
  usedBy?: readonly string[];
  removeBlocked: string | null;
  onRemove?: () => Promise<void>;
  kindBlocked: string | KindBlockedMap | null;
  saving: boolean;
  removing: boolean;
  locked: boolean;
  onCancel: () => void;
  onSave: (next: ModelForm) => Promise<void>;
}) {
  const [draft, setDraft] = useState<ModelForm>(model);
  const returnFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null
  );
  useEffect(() => () => {
    const target = returnFocusRef.current;
    if (target?.isConnected && (!document.activeElement || document.activeElement === document.body)) {
      target.focus();
    }
  }, []);
  const initialQuotaMode: QuotaPauseMode =
    model.quotaPauseBelowPercent === "0"
      ? "off"
      : parseProviderQuotaPausePercent(model.quotaPauseBelowPercent) !== null
        ? "custom"
        : "follow";
  const [quotaMode, setQuotaMode] = useState<QuotaPauseMode>(initialQuotaMode);
  const [quotaCustomInput, setQuotaCustomInput] = useState<string>(
    initialQuotaMode === "custom"
      ? (model.quotaPauseBelowPercent ?? "15")
      : String(providerQuotaThreshold ?? 15)
  );
  const [error, setError] = useState<FooterError | null>(null);
  // A price half typed (or a Price as with nothing picked) cannot be saved.
  const [priceValid, setPriceValid] = useState(true);
  const changed = serializeModelForm(draft) !== serializeModelForm(model);
  const custom = providerType === "custom";
  const cindy = providerType === "cindy";
  const supportsDecision = providerSupportsDecision(providerType);
  const supportsEmbedding = providerSupportsEmbedding(providerType);
  const availableKinds = ALL_KINDS.filter((k) =>
    k.value === "chat"
    || (k.value === "decision" && supportsDecision)
    || (k.value === "embedding" && supportsEmbedding)
  );
  const showKind = availableKinds.length > 1;
  const decision = draft.kind === "decision";
  const embedding = draft.kind === "embedding";
  const nonChat = decision || embedding;

  const blockReasonFor = (target: ModelForm["kind"]): string | null => {
    if (target === model.kind || !kindBlocked) return null;
    if (typeof kindBlocked === "string") {
      return model.kind === "chat" && target !== "chat" ? kindBlocked : null;
    }
    return kindBlocked[target] ?? null;
  };
  const blockMessages = Array.from(
    new Set(
      availableKinds
        .map((k) => blockReasonFor(k.value))
        .filter((msg): msg is string => Boolean(msg))
    )
  );
  const showContextWindow = !nonChat && providerType !== "acp";
  const windowError = showContextWindow ? contextWindowError(draft.contextWindowTokens ?? "") : "";
  const quotaPauseError = supportsQuota && quotaMode === "custom"
    ? (quotaCustomInput.trim() === ""
      ? "Enter a whole number from 1 to 99."
      : providerQuotaPauseError(quotaCustomInput))
    : "";
  const quotaPauseInvalid = Boolean(quotaPauseError);
  const effectivePriceValid = embedding ? true : priceValid;
  const priceMatch = usePriceMatch(embedding ? "" : providerName, embedding ? "" : draft.modelId);
  const contextWindowSuggestion = suggestedContextWindow !== undefined
    ? { tokens: suggestedContextWindow, source: `${providerLabel}'s model list` }
    : priceMatch?.contextWindow
      ? { tokens: priceMatch.contextWindow.tokens, source: priceMatch.contextWindow.label }
      : null;

  const busy = saving || removing;
  const submit = async () => {
    setError(null);
    try {
      await onSave(draft);
    } catch (err) {
      setError({ message: "Couldn't save.", detail: errorText(err) });
    }
  };
  const handleRemove = async () => {
    if (!onRemove || removeBlocked || busy || locked) return;
    setError(null);
    try {
      await onRemove();
    } catch (err) {
      setError({ message: `Couldn't remove ${draft.modelId || "model"}.`, detail: errorText(err) });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-slot="model-editor"
        aria-label={`Edit ${draft.modelId || "model"}`}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef.current;
          if (target?.isConnected && (!document.activeElement || document.activeElement === document.body || document.activeElement === target)) {
            event.preventDefault();
            target.focus();
          }
        }}
        className="flex max-h-[min(86dvh,760px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-soft px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <ProviderMark letter={modelVendor(draft.modelId, providerType).letter} size="sm" />
            <div className="min-w-0">
              <DialogTitle className="truncate font-mono text-sm font-semibold leading-snug">
                {draft.modelId || "unnamed"}
              </DialogTitle>
              <DialogDescription className="truncate text-2xs text-faint">
                {providerLabel}
              </DialogDescription>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onCancel}
            className="hit relative flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/45 focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-40"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-4">
      {usedBy && usedBy.length > 0 ? (
        <div
          data-slot="model-used-by"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border-soft bg-panel px-2.5 py-1.5 text-2xs text-muted-foreground"
        >
          <span className="font-medium text-faint">Used by</span>
          {usedBy.map((label) => (
            <span key={label} className="rounded bg-sel px-1.5 py-px text-muted-foreground">{label}</span>
          ))}
        </div>
      ) : null}
      {showKind ? (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-semibold text-muted-foreground">Kind</span>
          <ToggleGroup
            type="single"
            spacing={1.5}
            aria-label="Kind"
            disabled={saving}
            className={availableKinds.length === 3 ? "grid w-full grid-cols-3 max-sm:grid-cols-1" : "grid w-full grid-cols-2"}
            value={draft.kind}
            onValueChange={(value) => {
              if (!value) return;
              const nextKind = value as ModelForm["kind"];
              // PriceField unmounts in embedding mode and remounts from the last
              // valid draft.price (or Automatic) when returning to chat/decision.
              if (nextKind === "embedding" || draft.kind === "embedding") {
                setPriceValid(true);
              }
              setDraft({ ...draft, kind: nextKind });
            }}
          >
            {availableKinds.map((kind) => (
              <ToggleGroupItem
                key={kind.value}
                value={kind.value}
                disabled={blockReasonFor(kind.value) !== null}
                className={OPTION_CLASS}
              >
                <span className="text-xs font-semibold text-foreground">{kind.label}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {decision ? <p className="text-xs leading-relaxed text-chrome">{DECISION_HELP}</p> : null}
          {embedding ? <p className="text-xs leading-relaxed text-chrome">{EMBEDDING_HELP}</p> : null}
          {blockMessages.map((msg) => (
            <p key={msg} className="text-2xs leading-snug text-chrome">{msg}</p>
          ))}
        </div>
      ) : null}
      {(custom || cindy) && !nonChat ? (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-semibold text-muted-foreground">Protocol</span>
          {/* Frozen while its save is on its way: a choice made then would
              be closed away unsaved. */}
          <ToggleGroup
            type="single"
            spacing={1.5}
            aria-label="Protocol"
            disabled={saving}
            className="grid w-full grid-cols-3 max-sm:grid-cols-1"
            value={draft.protocol}
            // A pressed option pressed again stays chosen: there is
            // always a protocol.
            onValueChange={(value) => { if (value) setDraft({ ...draft, protocol: value as ModelProtocolChoice }); }}
          >
            {PROTOCOLS.map((protocol) => (
              <ToggleGroupItem key={protocol.value} value={protocol.value} className={OPTION_CLASS}>
                <span className="text-xs font-semibold text-foreground">{protocol.label}</span>
                <span className="text-2xs font-normal leading-snug text-faint">{protocol.detail}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {cindy && detectedProtocol && draft.protocol !== detectedProtocol ? (
            <p data-protocol-note className="text-2xs text-chrome">
              Cindy default: {PROTOCOL_LABELS[detectedProtocol]}
            </p>
          ) : null}
        </div>
      ) : null}
      {nonChat ? null : (
        <div className="flex flex-col">
          <span className="pb-1 text-xs font-semibold text-muted-foreground">Capabilities</span>
          <CapabilityRow
            label="Image input"
            disabled={saving}
            checked={draft.input.includes("image")}
            onChange={(on) => setDraft({ ...draft, input: setModelInput(draft.input, "image", on) })}
          />
          <CapabilityRow
            label="Reasoning"
            disabled={saving}
            checked={draft.supportsReasoning}
            onChange={(on) => setDraft({ ...draft, supportsReasoning: on })}
          />
          <ListValues draft={draft} declared={declared} providerName={providerLabel} disabled={saving} onChange={setDraft} />
        </div>
      )}
      {showContextWindow ? (
        <ContextWindowRow
          value={draft.contextWindowTokens ?? ""}
          error={windowError}
          globalThreshold={globalCompressionThreshold}
          suggestion={contextWindowSuggestion}
          disabled={saving}
          onChange={(value) => {
            const { contextWindowTokens: _old, ...rest } = draft;
            // Emptied where none was saved: as it was, not a change.
            setDraft(value === "" && model.contextWindowTokens === undefined ? rest : { ...rest, contextWindowTokens: value });
          }}
        />
      ) : null}
      {decision ? (
        <AutoCalibrationSection
          modelId={draft.modelId}
          calibration={decisionCalibration}
          hasSecondLook={hasSecondLook}
          disabled={saving || locked}
          onResetCalibration={onResetCalibration}
        />
      ) : null}
      {supportsQuota ? (
        <QuotaPauseSection
          providerQuotaThreshold={providerQuotaThreshold}
          quotaEntry={quotaEntry}
          mode={quotaMode}
          customInput={quotaCustomInput}
          error={quotaPauseError}
          disabled={saving || locked}
          onModeChange={(nextMode) => {
            setQuotaMode(nextMode);
            const { quotaPauseBelowPercent: _old, ...rest } = draft;
            if (nextMode === "follow") {
              setDraft(rest);
            } else if (nextMode === "off") {
              setDraft({ ...rest, quotaPauseBelowPercent: "0" });
            } else {
              const seed = quotaCustomInput.trim() || String(providerQuotaThreshold ?? 15);
              setQuotaCustomInput(seed);
              setDraft({ ...rest, quotaPauseBelowPercent: seed });
            }
          }}
          onCustomChange={(nextValue) => {
            setQuotaCustomInput(nextValue);
            const { quotaPauseBelowPercent: _old, ...rest } = draft;
            setDraft({ ...rest, quotaPauseBelowPercent: nextValue });
          }}
        />
      ) : null}
      {embedding ? null : (
        <PriceField
          providerName={providerName}
          modelId={draft.modelId}
          value={draft.price}
          match={priceMatch}
          disabled={saving}
          onChange={(price, valid) => {
            const { price: _old, ...rest } = draft;
            setDraft(price ? { ...rest, price } : rest);
            setPriceValid(valid);
          }}
        />
      )}
        </div>

        <div className="flex shrink-0 flex-col gap-2.5 border-t border-border-soft bg-panel/60 px-5 py-3">
          {/* Save, below it, is the way to try again. */}
          {error ? <InlineError detail={error.detail}>{error.message}</InlineError> : null}
          <div className="flex flex-wrap items-center justify-between gap-2 pointer-coarse:gap-3">
            {onRemove ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={Boolean(removeBlocked) || busy || locked}
                title={removeBlocked ?? `Remove ${draft.modelId || "model"}`}
                onClick={() => void handleRemove()}
              >
                {removing ? "Removing…" : "Remove model"}
              </Button>
            ) : <span />}
            <div className="flex flex-wrap justify-end gap-2 pointer-coarse:gap-3">
              <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>Cancel</Button>
              <Button
                size="sm"
                disabled={!changed || !effectivePriceValid || Boolean(windowError) || quotaPauseInvalid || busy || locked}
                onClick={() => void submit()}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CapabilityRow({ label, detail, disabled, checked, onChange }: {
  label: string;
  detail?: string;
  disabled: boolean;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-3 border-t border-border-soft py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{label}</div>
        {detail ? <p className="text-xs leading-relaxed text-chrome">{detail}</p> : null}
      </div>
      <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

/** Optional native model context window; empty uses the global compression
 *  threshold. Shows the live effective compaction threshold and any one-click
 *  catalog/provider suggestion. */
function ContextWindowRow({
  value,
  error,
  globalThreshold,
  suggestion,
  disabled,
  onChange
}: {
  value: string;
  error: string;
  globalThreshold: number;
  suggestion: { tokens: number; source: string } | null;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const parsed = error ? null : parseContextWindowTokens(value);
  const effective = parsed !== null ? effectiveCompressionThresholdTokens(globalThreshold, parsed) : null;
  const ratioCap = parsed !== null ? Math.floor(parsed * MODEL_CONTEXT_WINDOW_COMPACTION_RATIO) : null;
  const effectiveLine = parsed !== null && effective !== null && ratioCap !== null
    ? ratioCap < globalThreshold
      ? `Compacts at ${effective.toLocaleString("en-US")} tokens (90% of window).`
      : `Compacts at ${effective.toLocaleString("en-US")} tokens (capped by global threshold).`
    : `Blank uses global threshold (${globalThreshold.toLocaleString("en-US")}).`;

  return (
    <div className="flex flex-col">
      <span className="pb-1 text-xs font-semibold text-muted-foreground">Context</span>
      <div className="flex items-start gap-3 border-t border-border-soft py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-sm">Context window</div>
          <p data-context-window-summary className="text-xs leading-relaxed text-chrome">
            {effectiveLine}
          </p>
          {error ? <p className="mt-1 text-xs text-destructive" role="status">{error}</p> : null}
          {suggestion ? (
            parsed === suggestion.tokens ? (
              <p data-context-window-note className="mt-1 text-2xs text-faint">
                From {suggestion.source}
              </p>
            ) : (
              <div data-context-window-suggestion className="mt-1.5 flex flex-wrap items-center gap-2 text-2xs text-chrome">
                <span>Suggested: {suggestion.tokens.toLocaleString("en-US")} ({suggestion.source}).</span>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  onClick={() => onChange(String(suggestion.tokens))}
                >
                  Use
                </Button>
              </div>
            )
          ) : null}
        </div>
        <div className="w-40 shrink-0">
          <TextField
            ariaLabel="Context window"
            value={value}
            placeholder="Default"
            suffix="tokens"
            disabled={disabled}
            onChange={onChange}
          />
        </div>
      </div>
    </div>
  );
}

function defaultTaskCalibration(task: "monitorCheck" | "toolReview"): DecisionScreenCalibrationTaskDto {
  return task === "monitorCheck"
    ? { threshold: 0.15, samples: 0, positives: 0, shadows: 0, warmupTarget: 15, warmupThreshold: 0.15, fallbackThreshold: 0.4, updatedAt: null }
    : { threshold: 0.05, samples: 0, positives: 0, shadows: 0, warmupTarget: 15, warmupThreshold: 0.05, fallbackThreshold: 0.1, updatedAt: null };
}

function AutoCalibrationSection({
  modelId,
  calibration,
  hasSecondLook,
  disabled,
  onResetCalibration
}: {
  modelId: string;
  calibration: DecisionScreenCalibrationModelDto | null;
  hasSecondLook: DecisionScreenSecondLookAvailability;
  disabled: boolean;
  onResetCalibration?: (modelId: string) => Promise<void>;
}) {
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const monitorCal = calibration?.monitorCheck ?? defaultTaskCalibration("monitorCheck");
  const toolCal = calibration?.toolReview ?? defaultTaskCalibration("toolReview");
  const totalSamples = monitorCal.samples + toolCal.samples;

  const handleReset = async () => {
    if (!onResetCalibration || resetting) return;
    setResetting(true);
    setResetError(null);
    try {
      await onResetCalibration(modelId);
    } catch (err) {
      setResetError(errorText(err));
    } finally {
      setResetting(false);
    }
  };

  return (
    <div data-slot="screen-thresholds" className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted-foreground">Auto calibration</span>
        {onResetCalibration ? (
          <button
            type="button"
            data-screen-calibration-reset
            disabled={disabled || resetting || totalSamples === 0}
            className="hit relative flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-chrome transition-colors hover:bg-sel hover:text-foreground disabled:opacity-40 pointer-coarse:min-h-7"
            onClick={() => void handleReset()}
          >
            <RotateCcw className="h-3 w-3" />
            <span>{resetting ? "Resetting…" : "Reset"}</span>
          </button>
        ) : null}
      </div>
      <div className="divide-y divide-border-soft rounded-md border border-border-soft bg-panel">
        <AutoCalibrationRow
          taskKey="monitorCheck"
          label="Monitor check"
          calibration={monitorCal}
          hasSecondLook={hasSecondLook.monitorCheck}
        />
        <AutoCalibrationRow
          taskKey="toolReview"
          label="Tool review"
          calibration={toolCal}
          hasSecondLook={hasSecondLook.toolReview}
        />
      </div>
      {resetError ? <p className="mt-1 text-xs text-destructive" role="status">{resetError}</p> : null}
    </div>
  );
}

function AutoCalibrationRow({
  taskKey,
  label,
  calibration,
  hasSecondLook
}: {
  taskKey: "monitorCheck" | "toolReview";
  label: string;
  calibration: DecisionScreenCalibrationTaskDto;
  hasSecondLook: boolean;
}) {
  const warmedUp = calibration.samples >= calibration.warmupTarget;

  const badge = !hasSecondLook
    ? { text: `Default · ${calibration.fallbackThreshold.toFixed(2)}`, tone: "bg-sel text-muted-foreground" }
    : warmedUp
      ? { text: `Auto · ${calibration.threshold.toFixed(2)}`, tone: "bg-live/15 text-live" }
      : { text: `Warming up · ${calibration.warmupThreshold.toFixed(2)}`, tone: "bg-status-input/15 text-status-input-fg" };

  return (
    <div
      data-screen-threshold-row={taskKey}
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2.5 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <span className={`rounded px-1.5 py-px font-mono text-2xs ${badge.tone}`}>
          {badge.text}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2 text-2xs text-faint">
        {!hasSecondLook ? (
          <span>No Judgement LLM</span>
        ) : warmedUp ? (
          <span>{calibration.samples} checks</span>
        ) : (
          <span>{calibration.samples}/{calibration.warmupTarget} checks</span>
        )}
      </div>
    </div>
  );
}

/** Where the values came from: the provider's own list says so, and a model
 *  changed by hand gets a way back to the list's values. */
function ListValues({ draft, declared, providerName, disabled, onChange }: {
  draft: ModelForm;
  declared: ProviderModelCatalogItem["declared"];
  providerName: string;
  disabled: boolean;
  onChange: (next: ModelForm) => void;
}) {
  // A capability the list doesn't mention defaults on.
  const listValues = declared && Object.keys(declared).length > 0
    ? { image: declared.image ?? true, reasoning: declared.reasoning ?? true }
    : null;
  if (!listValues) return null;
  const matches = draft.input.includes("image") === listValues.image && draft.supportsReasoning === listValues.reasoning;
  return matches ? (
    <span data-cap-note className="pt-1 text-2xs text-faint">From {providerName}&apos;s model list</span>
  ) : (
    <button
      type="button"
      data-cap-reset
      disabled={disabled}
      className="hit relative flex items-center gap-1 self-start rounded px-1.5 py-0.5 text-2xs text-chrome transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-7"
      onClick={() =>
        onChange({
          ...draft,
          input: listValues.image ? [...DEFAULT_MODEL_INPUTS] : ["text"],
          supportsReasoning: listValues.reasoning
        })
      }
    >
      <RotateCcw className="h-3 w-3" />
      <span>Use {providerName}&apos;s values</span>
    </button>
  );
}

type QuotaPauseMode = "follow" | "custom" | "off";

const MODEL_QUOTA_CHIPS = [5, 10, 15, 20, 30] as const;

function QuotaPauseSection({
  providerQuotaThreshold,
  quotaEntry,
  mode,
  customInput,
  error,
  disabled,
  onModeChange,
  onCustomChange
}: {
  providerQuotaThreshold?: number;
  quotaEntry?: AcpProviderQuotaEntry;
  mode: QuotaPauseMode;
  customInput: string;
  error: string;
  disabled: boolean;
  onModeChange: (next: QuotaPauseMode) => void;
  onCustomChange: (next: string) => void;
}) {
  const hasAccountDefault = providerQuotaThreshold !== undefined;
  const showOffOption = hasAccountDefault || mode === "off";
  const eff = effectiveQuotaPauseBelowPercent(
    providerQuotaThreshold,
    mode === "off"
      ? 0
      : mode === "custom"
        ? (parseModelQuotaPausePercent(customInput) ?? undefined)
        : undefined
  );
  const buckets = quotaEntry?.status === "ok" ? quotaEntry.buckets : [];
  const lowest = buckets.reduce<(typeof buckets)[number] | null>(
    (min, b) => (!min || b.remainingPercent < min.remainingPercent ? b : min),
    null
  );
  const wouldPause = eff.threshold !== null && lowest !== null && lowest.remainingPercent < eff.threshold;

  return (
    <div data-slot="model-quota-pause" className="flex flex-col gap-2">
      <span className="text-xs font-semibold text-muted-foreground">Quota auto-pause</span>
      <p className="text-xs leading-relaxed text-chrome">
        Pause and use fallbacks below this remaining quota %.
      </p>
      <ToggleGroup
        type="single"
        spacing={1.5}
        aria-label="Quota auto-pause mode"
        disabled={disabled}
        className={showOffOption ? "grid w-full grid-cols-3 max-sm:grid-cols-1" : "grid w-full grid-cols-2 max-sm:grid-cols-1"}
        value={mode}
        onValueChange={(value) => { if (value) onModeChange(value as QuotaPauseMode); }}
      >
        <ToggleGroupItem value="follow" className={OPTION_CLASS}>
          <span className="text-xs font-semibold text-foreground">
            {hasAccountDefault ? `Follow account (< ${providerQuotaThreshold}%)` : "Follow account (Off)"}
          </span>
        </ToggleGroupItem>
        <ToggleGroupItem value="custom" className={OPTION_CLASS}>
          <span className="text-xs font-semibold text-foreground">Custom threshold</span>
        </ToggleGroupItem>
        {showOffOption ? (
          <ToggleGroupItem value="off" className={OPTION_CLASS}>
            <span className="text-xs font-semibold text-foreground">Never auto-pause</span>
          </ToggleGroupItem>
        ) : null}
      </ToggleGroup>

      {mode === "custom" ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <span className="text-xs text-muted-foreground">Pause below</span>
          <div className="flex items-center gap-1">
            <div className="w-16">
              <TextField
                ariaLabel="Model auto-pause below percent"
                value={customInput}
                placeholder="15"
                mono
                disabled={disabled}
                onChange={(next) => onCustomChange(next.replace(/[^\d]/g, "").slice(0, 2))}
              />
            </div>
            <span className="text-xs text-faint">%</span>
          </div>
          <div className="flex flex-wrap gap-1 pointer-coarse:gap-2">
            {MODEL_QUOTA_CHIPS.map((pct) => {
              const active = customInput.trim() === String(pct);
              return (
                <button
                  key={pct}
                  type="button"
                  disabled={disabled}
                  onClick={() => onCustomChange(String(pct))}
                  className={
                    active
                      ? "hit relative inline-flex h-7 items-center justify-center rounded border border-status-review/70 bg-status-review/10 px-2 text-2xs font-medium tabular-nums text-foreground pointer-coarse:min-w-9 pointer-coarse:px-2.5"
                      : "hit relative inline-flex h-7 items-center justify-center rounded border border-border-soft bg-panel px-2 text-2xs tabular-nums text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-w-9 pointer-coarse:px-2.5"
                  }
                >
                  {pct}%
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="text-xs text-destructive" role="status">{error}</p>
      ) : lowest ? (
        <p className={wouldPause ? "text-2xs text-meter-warn-fg" : "text-2xs text-faint"}>
          {wouldPause && eff.threshold !== null
            ? `Currently below threshold: ${lowest.name} is ${lowest.remainingPercent}% (< ${eff.threshold}%).`
            : `Lowest window now: ${lowest.name} ${lowest.remainingPercent}%.`}
        </p>
      ) : quotaEntry?.status === "ok" && quotaEntry.balance?.kind === "personal" ? (
        <p className="text-2xs text-faint">Applies only to percentage quota windows (not personal credit balances).</p>
      ) : null}
    </div>
  );
}
