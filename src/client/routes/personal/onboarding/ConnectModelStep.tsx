import { useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, Check, ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchSelect, type SearchSelectOption } from "@/components/ui/search-select";
import { InlineError } from "@/components/ViewState";
import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { cn } from "@/lib/utils";
import { API_KEY_PAGES, providerTypeLabel } from "@/routes/settings/provider-display";
import { defaultProviderName } from "@/routes/projects/setup/quick-model";
import type { QuickModelForm, SaveTarget } from "@/routes/projects/setup/types";
import type { ProviderModelCatalogItem } from "@shared/api-contracts";
import type { ProviderType, SettingsConfigResponse } from "@shared/settings";
import type { OnboardingActionError, OnboardingProbeWarning } from "./FirstRunOnboarding";

interface ProviderChoice {
  type: ProviderType;
  mark: string;
  subtitle: string;
}

const PROVIDER_CHOICES: readonly ProviderChoice[] = [
  { type: "codex", mark: "C", subtitle: "No API key needed" },
  { type: "anthropic", mark: "A", subtitle: "Claude via API key" },
  { type: "openai", mark: "O", subtitle: "GPT via API key" },
  { type: "google", mark: "G", subtitle: "Gemini via API key" },
  { type: "kilo", mark: "K", subtitle: "Multi-model gateway" },
  { type: "openai-compatible", mark: "U", subtitle: "Custom endpoint" }
];

const MODEL_PLACEHOLDERS: Record<ProviderType, string> = {
  anthropic: "e.g. claude-sonnet-4-5",
  openai: "e.g. gpt-4.1",
  google: "e.g. gemini-2.5-pro",
  kilo: "e.g. kilo-auto/balanced",
  codex: "e.g. gpt-5",
  "openai-compatible": "e.g. claude-sonnet-4-5",
  acp: "e.g. gemini-2.5-pro"
};

const INPUT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-11";

export function ConnectModelStep({
  config,
  form,
  setForm,
  onSelectProvider,
  fetchedModels,
  fetchingModels,
  manualModelMode,
  setManualModelMode,
  pickerOpen,
  setPickerOpen,
  onFetchModels,
  onSignInCodex,
  onSave,
  authenticatedCodexProvider,
  saving,
  notice,
  probeWarning,
  actionError,
  continueLabel
}: {
  config: SettingsConfigResponse;
  form: QuickModelForm;
  setForm: (updater: QuickModelForm | ((current: QuickModelForm) => QuickModelForm)) => void;
  onSelectProvider: (type: ProviderType) => void;
  fetchedModels: readonly ProviderModelCatalogItem[] | null;
  fetchingModels: boolean;
  manualModelMode: boolean;
  setManualModelMode: (manual: boolean) => void;
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  onFetchModels: () => void;
  onSignInCodex: () => void;
  onSave: () => void;
  authenticatedCodexProvider: string;
  saving: SaveTarget;
  notice: string;
  probeWarning: OnboardingProbeWarning | null;
  actionError: OnboardingActionError | null;
  continueLabel: string;
}) {
  const [showAdvanced, setShowAdvanced] = useState(false);

  const isCodex = form.providerType === "codex";
  const isCustom = form.providerType === "openai-compatible";
  const isKilo = form.providerType === "kilo";
  const providerName = form.providerName.trim();
  const savedProvider = config.models.providers[providerName];
  const savedKeyConfigured = Boolean(
    savedProvider && savedProvider.type === form.providerType && savedProvider.apiKeyConfigured
  );
  const codexAuthStatus = savedProvider?.type === "codex" ? savedProvider.auth?.status : undefined;
  const codexSignedIn =
    isCodex && (codexAuthStatus === "authenticated" || (Boolean(providerName) && authenticatedCodexProvider === providerName));

  const keyUrl = API_KEY_PAGES[form.providerType];
  const providerLabel = providerTypeLabel(form.providerType);
  const defaultAlias = defaultProviderName(form.providerType);
  const hasCatalog = Boolean(fetchedModels && fetchedModels.length > 0);
  const showDropdown = hasCatalog && !manualModelMode;

  const modelOptions = useMemo<SearchSelectOption[]>(
    () => (fetchedModels ?? []).map((item) => ({ value: item.id, label: item.id })),
    [fetchedModels]
  );

  const busy = Boolean(saving) || fetchingModels;
  const canSave = !busy && Boolean(form.model.trim()) && (!isCodex || codexSignedIn);

  const renderModelField = () => {
    if (showDropdown && fetchedModels) {
      return (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Default model</span>
            <div className="flex items-center gap-2.5">
              <span className="rounded-full bg-phase-done/10 px-2 py-0.5 text-[11px] font-medium text-phase-done">
                {fetchedModels.length} {fetchedModels.length === 1 ? "model" : "models"}
              </span>
              <button
                type="button"
                onClick={() => { setManualModelMode(true); setPickerOpen(false); }}
                className="inline-flex items-center text-xs text-primary hover:underline pointer-coarse:min-h-11"
              >
                Enter ID manually
              </button>
            </div>
          </div>
          <SearchSelect
            aria-label="Default model"
            value={form.model}
            placeholder="Select a model"
            options={modelOptions}
            searchPlaceholder="Search models…"
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            className="w-full font-mono text-sm"
            itemClassName="font-mono text-xs"
            onValueChange={(value) => setForm((current) => ({ ...current, model: value }))}
            footer={
              <div className="flex items-center justify-between gap-2 text-[11px] text-faint">
                <span>Live from {providerLabel} /models</span>
                <button
                  type="button"
                  onClick={() => { setManualModelMode(true); setPickerOpen(false); }}
                  className="text-primary hover:underline"
                >
                  Enter custom ID
                </button>
              </div>
            }
          />
          <span className="text-xs text-faint">
            Used for your personal agent, managers, and workers. You can split routes per role in Settings later.
          </span>
        </div>
      );
    }

    const placeholder = MODEL_PLACEHOLDERS[form.providerType];
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="setup-default-model" className="text-xs font-medium text-foreground">
            Default model
          </label>
          {hasCatalog && fetchedModels ? (
            <button
              type="button"
              onClick={() => { setManualModelMode(false); setPickerOpen(true); }}
              className="inline-flex items-center text-xs text-primary hover:underline pointer-coarse:min-h-11"
            >
              Pick from {fetchedModels.length} fetched models
            </button>
          ) : isCodex ? (
            <button
              type="button"
              disabled={busy}
              onClick={onFetchModels}
              className="inline-flex items-center text-xs text-primary hover:underline pointer-coarse:min-h-11 disabled:opacity-50"
            >
              {fetchingModels ? "Loading…" : "Fetch available models"}
            </button>
          ) : null}
        </div>
        <input
          id="setup-default-model"
          value={form.model}
          placeholder={placeholder}
          onChange={(event) => setForm((current) => ({ ...current, model: event.target.value }))}
          className={cn(INPUT_CLASS, "font-mono")}
          {...DISABLE_TEXT_ASSIST_PROPS}
        />
        <span className="text-xs text-faint">
          {fetchedModels === null
            ? isCodex
              ? "Pick from your ChatGPT plan models or enter a model ID directly."
              : "Click Fetch models after pasting your API key to pick from your provider's live list, or type a model ID directly."
            : "Enter any model ID supported by this provider."}
        </span>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground text-balance">Connect a model</h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          Pick a provider to power your personal agent, managers, and workers. You can add more models or adjust routing in Settings anytime.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Model provider">
        {PROVIDER_CHOICES.map((choice) => {
          const selected = choice.type === form.providerType;
          const label = providerTypeLabel(choice.type);
          return (
            <button
              key={choice.type}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={Boolean(saving)}
              onClick={() => onSelectProvider(choice.type)}
              className={cn(
                "flex min-w-0 flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors pointer-coarse:min-h-11 disabled:opacity-60",
                selected
                  ? "border-primary bg-primary/5 ring-1 ring-primary"
                  : "border-border-soft bg-panel hover:border-border"
              )}
            >
              <div className="flex w-full min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded text-[11px] font-semibold",
                    selected ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"
                  )}
                >
                  {choice.mark}
                </span>
                <span className="truncate text-xs font-semibold text-foreground">{label}</span>
              </div>
              <span className="text-[11px] leading-snug text-muted-foreground">{choice.subtitle}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-col gap-3.5 rounded-xl border border-border-soft bg-panel p-4">
        {isCodex ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-soft bg-background p-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Sign in through your browser</div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Use your ChatGPT plan. Your account's available models load automatically after sign-in.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant={codexSignedIn ? "outline" : "default"}
                disabled={busy}
                onClick={onSignInCodex}
              >
                {saving === "codex"
                  ? "Signing in…"
                  : codexSignedIn
                    ? "Sign in again"
                    : "Continue with ChatGPT"}
              </Button>
            </div>

            {codexSignedIn ? renderModelField() : null}

            <button
              type="button"
              onClick={() => setShowAdvanced((open) => !open)}
              className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
            >
              {showAdvanced ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
              Advanced (provider alias)
            </button>
            {showAdvanced ? (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="setup-provider-alias" className="text-xs font-medium text-foreground">
                  Provider name
                </label>
                <input
                  id="setup-provider-alias"
                  value={form.providerName}
                  placeholder={defaultAlias}
                  onChange={(event) => setForm((current) => ({ ...current, providerName: event.target.value }))}
                  className={cn(INPUT_CLASS, "font-mono")}
                  {...DISABLE_TEXT_ASSIST_PROPS}
                />
                <span className="text-xs text-faint">Use codex unless you need more than one ChatGPT sign-in.</span>
              </div>
            ) : null}
          </>
        ) : (
          <>
            {isCustom ? (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="setup-base-url" className="text-xs font-medium text-foreground">
                  Base URL
                </label>
                <input
                  id="setup-base-url"
                  value={form.baseURL}
                  placeholder="https://api.example.com/v1"
                  onChange={(event) => setForm((current) => ({ ...current, baseURL: event.target.value }))}
                  className={cn(INPUT_CLASS, "font-mono")}
                  {...DISABLE_TEXT_ASSIST_PROPS}
                />
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor="setup-api-key" className="text-xs font-medium text-foreground">
                  API key
                </label>
                {keyUrl ? (
                  <a
                    href={keyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline pointer-coarse:min-h-11"
                  >
                    Get an API key
                    <ExternalLink className="size-3" aria-hidden />
                  </a>
                ) : null}
              </div>
              <div className="flex items-stretch gap-2">
                <input
                  id="setup-api-key"
                  type="password"
                  value={form.apiKey}
                  aria-invalid={actionError?.field === "apiKey" || undefined}
                  placeholder={savedKeyConfigured ? "Saved — enter a new key to replace" : isCustom ? "sk-..." : "Paste your API key"}
                  onChange={(event) => setForm((current) => ({ ...current, apiKey: event.target.value }))}
                  className={cn(
                    INPUT_CLASS,
                    "min-w-0 flex-1",
                    actionError?.field === "apiKey" && "border-destructive focus:border-destructive focus:ring-destructive/20"
                  )}
                  {...DISABLE_TEXT_ASSIST_PROPS}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={onFetchModels}
                  className="h-9 shrink-0 pointer-coarse:h-11"
                >
                  {fetchingModels ? "Loading…" : fetchedModels !== null ? "Refresh" : "Fetch models"}
                </Button>
              </div>
            </div>

            {isKilo ? (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="setup-org-id" className="text-xs font-medium text-foreground">
                  Organization ID <span className="font-normal text-faint">(optional)</span>
                </label>
                <input
                  id="setup-org-id"
                  value={form.organizationId}
                  placeholder="org_..."
                  onChange={(event) => setForm((current) => ({ ...current, organizationId: event.target.value }))}
                  className={cn(INPUT_CLASS, "font-mono")}
                  {...DISABLE_TEXT_ASSIST_PROPS}
                />
              </div>
            ) : null}

            {renderModelField()}

            <button
              type="button"
              onClick={() => setShowAdvanced((open) => !open)}
              className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
            >
              {showAdvanced ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
              {isCustom ? "Advanced (provider name)" : "Advanced (provider name & base URL)"}
            </button>
            {showAdvanced ? (
              <div className={cn("grid gap-3", !isCustom && "sm:grid-cols-2")}>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="setup-provider-alias" className="text-xs font-medium text-foreground">
                    Provider name
                  </label>
                  <input
                    id="setup-provider-alias"
                    value={form.providerName}
                    placeholder={defaultAlias}
                    onChange={(event) => setForm((current) => ({ ...current, providerName: event.target.value }))}
                    className={cn(INPUT_CLASS, "font-mono")}
                    {...DISABLE_TEXT_ASSIST_PROPS}
                  />
                  <span className="text-xs text-faint">
                    Local prefix in model IDs (e.g. {providerName || defaultAlias}/…).
                  </span>
                </div>
                {!isCustom ? (
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="setup-base-url" className="text-xs font-medium text-foreground">
                      Base URL
                    </label>
                    <input
                      id="setup-base-url"
                      value={form.baseURL}
                      onChange={(event) => setForm((current) => ({ ...current, baseURL: event.target.value }))}
                      className={cn(INPUT_CLASS, "font-mono")}
                      {...DISABLE_TEXT_ASSIST_PROPS}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}

        {notice ? (
          <p data-slot="setup-notice" className="flex items-center gap-1.5 text-xs text-phase-done">
            <Check className="size-3.5 shrink-0" aria-hidden />
            <span>{notice}</span>
          </p>
        ) : null}

        {probeWarning ? (
          <div data-slot="setup-probe-warning" role="status" className="flex items-start gap-1.5 rounded-md bg-amber/10 px-2.5 py-2 text-xs text-amber">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
              <p>{probeWarning.text}</p>
              {probeWarning.detail ? (
                <p className="mt-1 font-mono text-[11px] opacity-85 [overflow-wrap:anywhere]">
                  {probeWarning.detail}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        {actionError ? <InlineError detail={actionError.detail}>{actionError.text}</InlineError> : null}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <span className="text-xs text-faint">
            {isCodex ? "Signed-in models are saved automatically." : "Fetching models also verifies your key."}
          </span>
          <Button type="button" size="sm" disabled={!canSave} onClick={onSave}>
            {saving === "models" ? "Saving…" : continueLabel}
            <ArrowRight className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>
    </div>
  );
}
