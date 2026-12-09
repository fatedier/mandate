import { useMemo, useState, type KeyboardEvent } from "react";
import { AlertTriangle, ArrowRight, Check, ChevronDown, ChevronRight, ExternalLink, Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchSelect, type SearchSelectOption } from "@/components/ui/search-select";
import { SimpleSelect } from "@/components/ui/select";
import { InlineError } from "@/components/ViewState";
import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { cn } from "@/lib/utils";
import { API_KEY_PAGES, providerTypeLabel } from "@/routes/settings/provider-display";
import { PROVIDER_PROXY_MODE_OPTIONS } from "@/routes/settings/provider-form";
import { CodexPendingPanel } from "@/routes/settings/settings-codex-auth";
import type { CodexLoginMode, CodexLoginSession } from "@/routes/settings/codex-login-flow";
import { categoryForProviderType, defaultDisplayName } from "@/routes/projects/setup/quick-model";
import type { QuickModelForm, SaveTarget, SetupProviderCategory } from "@/routes/projects/setup/types";
import type { ProviderModelCatalogItem } from "@shared/api-contracts";
import {
  PROVIDER_PROXY_DIRECT,
  providerProxyModeOf,
  type AcpPreset,
  type ProviderProxyMode,
  type ProviderType,
  type SettingsConfigPayload
} from "@shared/settings";
import type { OnboardingActionError, OnboardingProbeWarning } from "./FirstRunOnboarding";

interface ApiProviderChoice {
  type: Exclude<ProviderType, "codex" | "acp">;
  mark: string;
  subtitle: string;
}

const API_PROVIDER_CHOICES: readonly ApiProviderChoice[] = [
  { type: "anthropic", mark: "A", subtitle: "Claude via API key" },
  { type: "openai", mark: "O", subtitle: "GPT via API key" },
  { type: "google", mark: "G", subtitle: "Gemini via API key" },
  { type: "kilo", mark: "K", subtitle: "Multi-model gateway" },
  { type: "openai-compatible", mark: "U", subtitle: "Custom endpoint" }
];

interface AcpProviderChoice {
  preset: AcpPreset;
  mark: string;
  label: string;
  subtitle: string;
}

const ACP_PROVIDER_CHOICES: readonly AcpProviderChoice[] = [
  { preset: "codex", mark: "C", label: "Codex CLI", subtitle: "Local codex app-server" },
  { preset: "agy", mark: "A", label: "Antigravity", subtitle: "Local agy CLI" },
  { preset: "grok", mark: "G", label: "Grok CLI", subtitle: "Local grok CLI" },
  { preset: "droid", mark: "D", label: "Factory Droid", subtitle: "Local droid CLI" },
  { preset: "custom", mark: "L", label: "Custom ACP", subtitle: "Any ACP binary" }
];

const CATEGORY_TABS: ReadonlyArray<{ id: SetupProviderCategory; label: string }> = [
  { id: "api", label: "API key" },
  { id: "plan", label: "ChatGPT plan" },
  { id: "acp", label: "Local CLI (ACP)" }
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

const ACP_MODEL_PLACEHOLDERS: Record<AcpPreset, string> = {
  codex: "e.g. gpt-5.4",
  agy: "e.g. gemini-2.5-pro",
  grok: "e.g. grok-4",
  droid: "e.g. claude-sonnet-4-5",
  custom: "e.g. model-id"
};

const INPUT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-11";

export function ConnectModelStep({
  config,
  form,
  setForm,
  onSelectCategory,
  onSelectProvider,
  fetchedModels,
  fetchingModels,
  manualModelMode,
  setManualModelMode,
  pickerOpen,
  setPickerOpen,
  onFetchModels,
  onSignInCodex,
  codexSession = null,
  onCodexCompleteCallback,
  onCodexCancelLogin,
  onSave,
  authenticatedCodexProviders,
  saving,
  notice,
  probeWarning,
  actionError,
  continueLabel
}: {
  config: SettingsConfigPayload;
  form: QuickModelForm;
  setForm: (updater: QuickModelForm | ((current: QuickModelForm) => QuickModelForm)) => void;
  onSelectCategory: (category: SetupProviderCategory) => void;
  onSelectProvider: (type: ProviderType, acpPreset?: AcpPreset) => void;
  fetchedModels: readonly ProviderModelCatalogItem[] | null;
  fetchingModels: boolean;
  manualModelMode: boolean;
  setManualModelMode: (manual: boolean) => void;
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  onFetchModels: () => void;
  onSignInCodex: (mode: CodexLoginMode) => void;
  codexSession?: CodexLoginSession | null;
  onCodexCompleteCallback?: (callbackUrl: string) => void;
  onCodexCancelLogin?: () => void;
  onSave: () => void;
  authenticatedCodexProviders: ReadonlySet<string>;
  saving: SaveTarget;
  notice: string;
  probeWarning: OnboardingProbeWarning | null;
  actionError: OnboardingActionError | null;
  continueLabel: string;
}) {
  const [showAdvanced, setShowAdvanced] = useState(false);

  const activeCategory = categoryForProviderType(form.providerType);
  const isCodex = form.providerType === "codex";
  const isAcp = form.providerType === "acp";
  const isCustom = form.providerType === "openai-compatible";
  const isKilo = form.providerType === "kilo";

  const savedProvider = form.providerId && Object.hasOwn(config.models.providers, form.providerId)
    ? config.models.providers[form.providerId]
    : undefined;
  const savedKeyConfigured = Boolean(
    savedProvider && savedProvider.type === form.providerType && savedProvider.apiKeyConfigured
  );
  const savedProxyMode = savedProvider && savedProvider.type === form.providerType && savedProvider.type !== "acp"
    ? providerProxyModeOf(savedProvider.proxy)
    : "system";
  const savedProxyUrl = savedProvider && savedProvider.type === form.providerType && savedProvider.type !== "acp"
    ? (savedProvider.proxy === PROVIDER_PROXY_DIRECT ? "" : (savedProvider.proxy ?? ""))
    : "";
  const showSavedProxyAuthHint = Boolean(
    form.proxyMode === "custom"
    && form.proxyAuthConfigured
    && savedProxyMode === "custom"
    && form.proxy.trim() === savedProxyUrl.trim()
  );
  const codexAuthStatus = savedProvider?.type === "codex" ? savedProvider.auth?.status : undefined;
  const codexSignedIn =
    isCodex
    && (codexAuthStatus === "authenticated"
      || (Boolean(form.providerId) && authenticatedCodexProviders.has(form.providerId!)));

  const keyUrl = API_KEY_PAGES[form.providerType];
  const providerLabel = providerTypeLabel(form.providerType, isAcp ? form.acpPreset : undefined);
  const defaultName = defaultDisplayName(form.providerType, isAcp ? form.acpPreset : undefined);
  const hasCatalog = Boolean(fetchedModels && fetchedModels.length > 0);
  const showDropdown = hasCatalog && !manualModelMode;

  const modelOptions = useMemo<SearchSelectOption[]>(
    () => (fetchedModels ?? []).map((item) => ({ value: item.id, label: item.id })),
    [fetchedModels]
  );

  const busy = Boolean(saving) || fetchingModels || Boolean(codexSession);
  const canFetch = !busy && (
    isCodex
      ? codexSignedIn
      : isAcp
        ? Boolean(form.acpCommand.trim())
        : (savedKeyConfigured || Boolean(form.apiKey.trim())) && (!isCustom || Boolean(form.baseURL.trim()))
  );
  const hasRequiredConnection = isCodex
    ? codexSignedIn
    : isAcp
      ? Boolean(form.acpCommand.trim())
      : (savedKeyConfigured || Boolean(form.apiKey.trim())) && (!isCustom || Boolean(form.baseURL.trim()));
  const canSave = !busy && hasRequiredConnection && Boolean(form.model.trim());

  const handleFetchEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && canFetch) {
      event.preventDefault();
      onFetchModels();
    }
  };

  const handleSaveEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && canSave) {
      event.preventDefault();
      onSave();
    }
  };

  const footerHint = (() => {
    if (isCodex) {
      if (!codexSignedIn) return "Sign in with ChatGPT to load your plan models.";
      if (!form.model.trim()) return "Choose a default model to continue.";
      return "Signed-in models are saved automatically.";
    }
    if (isAcp) {
      if (!form.acpCommand.trim()) return "Enter your local CLI command, then click Fetch models.";
      if (!form.model.trim()) return "Click Fetch models to probe your CLI, or type a model ID.";
      return "Used as your default model (live voice needs an API key or ChatGPT plan later).";
    }
    if (isCustom && !form.baseURL.trim()) return "Enter your endpoint base URL and API key to continue.";
    if (!savedKeyConfigured && !form.apiKey.trim()) return "Paste your API key to fetch models and verify access.";
    if (!form.model.trim()) return "Click Fetch models to pick from live models, or enter a model ID.";
    return "Fetching models also verifies your key.";
  })();

  const renderProxyFields = () => (
    <div className="flex flex-col gap-3">
      <div className={cn("grid gap-3", form.proxyMode === "custom" && "sm:grid-cols-2")}>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-foreground">Proxy</span>
          <SimpleSelect
            aria-label="Proxy mode"
            value={form.proxyMode}
            options={PROVIDER_PROXY_MODE_OPTIONS}
            onValueChange={(next) =>
              setForm((current) => ({
                ...current,
                proxyMode: next as ProviderProxyMode,
                clearProxyAuth: false
              }))
            }
          />
        </div>
        {form.proxyMode === "custom" ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="setup-proxy-url" className="text-xs font-medium text-foreground">
              Proxy URL
            </label>
            <input
              id="setup-proxy-url"
              value={form.proxy}
              placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  proxy: event.target.value,
                  clearProxyAuth: false
                }))
              }
              onKeyDown={handleFetchEnter}
              className={cn(INPUT_CLASS, "font-mono text-xs")}
              {...DISABLE_TEXT_ASSIST_PROPS}
            />
          </div>
        ) : null}
      </div>
      {form.proxyMode === "custom" ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-faint">
            Supports http://, https://, socks5://, and socks5h:// (optional user:pass@).
          </span>
          {showSavedProxyAuthHint ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {form.clearProxyAuth
                  ? "Saved proxy credentials will be removed when you save."
                  : "Saved proxy credentials are kept — include user:pass@ to replace them."}
              </span>
              <button
                type="button"
                onClick={() =>
                  setForm((current) => ({ ...current, clearProxyAuth: !current.clearProxyAuth }))
                }
                className="inline-flex items-center text-xs text-primary hover:underline pointer-coarse:min-h-11"
              >
                {form.clearProxyAuth ? "Keep credentials" : "Remove credentials"}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );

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
                <span>{isAcp ? `Live from ${providerLabel}` : `Live from ${providerLabel} /models`}</span>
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
            Used for your personal agent, managers, workers, and background jobs. You can split routes in Settings later.
          </span>
        </div>
      );
    }

    const placeholder = isAcp ? ACP_MODEL_PLACEHOLDERS[form.acpPreset] : MODEL_PLACEHOLDERS[form.providerType];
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
              disabled={!canFetch}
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
          onKeyDown={handleSaveEnter}
          className={cn(INPUT_CLASS, "font-mono")}
          {...DISABLE_TEXT_ASSIST_PROPS}
        />
        <span className="text-xs text-faint">
          {fetchedModels === null
            ? isCodex
              ? "Pick from your ChatGPT plan models or enter a model ID directly."
              : isAcp
                ? "Click Fetch models to probe available CLI models, or type a model ID directly."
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
          Pick a provider to power your personal agent, managers, workers, and background jobs. You can add more or adjust routing in Settings anytime.
        </p>
      </div>

      <div
        role="tablist"
        aria-label="Connection method"
        className="grid grid-cols-3 gap-1 rounded-lg border border-border-soft bg-panel p-1"
      >
        {CATEGORY_TABS.map((tab) => {
          const active = tab.id === activeCategory;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              disabled={Boolean(saving)}
              onClick={() => onSelectCategory(tab.id)}
              className={cn(
                "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors pointer-coarse:min-h-11 disabled:opacity-60",
                active
                  ? "bg-background text-foreground shadow-xs ring-1 ring-border-soft"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeCategory === "api" ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Model provider">
          {API_PROVIDER_CHOICES.map((choice) => {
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
      ) : activeCategory === "acp" ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="ACP CLI preset">
          {ACP_PROVIDER_CHOICES.map((choice) => {
            const selected = isAcp && choice.preset === form.acpPreset;
            return (
              <button
                key={choice.preset}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={Boolean(saving)}
                onClick={() => onSelectProvider("acp", choice.preset)}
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
                  <span className="truncate text-xs font-semibold text-foreground">{choice.label}</span>
                </div>
                <span className="text-[11px] leading-snug text-muted-foreground">{choice.subtitle}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="flex flex-col gap-3.5 rounded-xl border border-border-soft bg-panel p-4">
        {isCodex ? (
          <>
            <div className="flex flex-col gap-3 rounded-lg border border-border-soft bg-background p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">
                    {codexSession ? "Signing in with ChatGPT…" : "Sign in through your browser"}
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {codexSession
                      ? "Open the link in any browser, or paste the callback URL below if localhost is unreachable."
                      : "Use your ChatGPT plan. No API key needed — sign in in your browser, or copy a link for another device."}
                  </p>
                </div>
                {codexSession ? null : (
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => onSignInCodex("link")}
                    >
                      <Link2 className="size-3.5" aria-hidden />
                      <span>Use link</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={codexSignedIn ? "outline" : "default"}
                      disabled={busy}
                      onClick={() => onSignInCodex("browser")}
                    >
                      {saving === "codex"
                        ? "Signing in…"
                        : codexSignedIn
                          ? "Sign in again"
                          : "Continue with ChatGPT"}
                    </Button>
                  </div>
                )}
              </div>
              {codexSession && onCodexCompleteCallback && onCodexCancelLogin ? (
                <CodexPendingPanel
                  key={codexSession.requestId}
                  session={codexSession}
                  onSubmitCallback={onCodexCompleteCallback}
                  onCancel={onCodexCancelLogin}
                />
              ) : null}
            </div>

            {codexSignedIn ? renderModelField() : null}

            <button
              type="button"
              onClick={() => setShowAdvanced((open) => !open)}
              className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
            >
              {showAdvanced ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
              Advanced (display name &amp; proxy)
            </button>
            {showAdvanced ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="setup-provider-alias" className="text-xs font-medium text-foreground">
                    Display name
                  </label>
                  <input
                    id="setup-provider-alias"
                    value={form.displayName}
                    placeholder={defaultName}
                    onChange={(event) => setForm((current) => ({ ...current, displayName: event.target.value }))}
                    className={INPUT_CLASS}
                  />
                  <span className="text-xs text-faint">Shown in Settings and model pickers. You can rename it anytime.</span>
                </div>
                {renderProxyFields()}
              </div>
            ) : null}
          </>
        ) : isAcp ? (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="setup-acp-command" className="text-xs font-medium text-foreground">
                CLI command
              </label>
              <div className="flex items-stretch gap-2">
                <input
                  id="setup-acp-command"
                  value={form.acpCommand}
                  placeholder={form.acpPreset === "custom" ? "e.g. my-acp-cli or /path/to/cli" : form.acpPreset}
                  onChange={(event) => setForm((current) => ({ ...current, acpCommand: event.target.value }))}
                  onKeyDown={handleFetchEnter}
                  className={cn(INPUT_CLASS, "min-w-0 flex-1 font-mono")}
                  {...DISABLE_TEXT_ASSIST_PROPS}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canFetch}
                  onClick={onFetchModels}
                  className="h-9 shrink-0 pointer-coarse:h-11"
                >
                  {fetchingModels ? "Loading…" : fetchedModels !== null ? "Refresh" : "Fetch models"}
                </Button>
              </div>
              <span className="text-xs text-faint">
                Runs your local CLI over ACP using your existing CLI login.
              </span>
            </div>

            {renderModelField()}

            <button
              type="button"
              onClick={() => setShowAdvanced((open) => !open)}
              className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
            >
              {showAdvanced ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
              Advanced (display name, args &amp; env)
            </button>
            {showAdvanced ? (
              <div className="flex flex-col gap-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="setup-provider-alias" className="text-xs font-medium text-foreground">
                      Display name
                    </label>
                    <input
                      id="setup-provider-alias"
                      value={form.displayName}
                      placeholder={defaultName}
                      onChange={(event) => setForm((current) => ({ ...current, displayName: event.target.value }))}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="setup-acp-args" className="text-xs font-medium text-foreground">
                      Arguments
                    </label>
                    <input
                      id="setup-acp-args"
                      value={form.acpArgs}
                      placeholder="e.g. acp"
                      onChange={(event) => setForm((current) => ({ ...current, acpArgs: event.target.value }))}
                      className={cn(INPUT_CLASS, "font-mono")}
                      {...DISABLE_TEXT_ASSIST_PROPS}
                    />
                  </div>
                </div>
                {form.acpPreset === "agy" ? (
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="setup-acp-app-data-dir" className="text-xs font-medium text-foreground">
                      Isolated data directory
                    </label>
                    <input
                      id="setup-acp-app-data-dir"
                      value={form.acpAppDataDir}
                      placeholder="mandate-acp"
                      onChange={(event) => setForm((current) => ({ ...current, acpAppDataDir: event.target.value }))}
                      className={cn(INPUT_CLASS, "font-mono")}
                      {...DISABLE_TEXT_ASSIST_PROPS}
                    />
                  </div>
                ) : form.acpPreset === "codex" ? (
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="setup-acp-model-provider" className="text-xs font-medium text-foreground">
                      Codex model provider
                    </label>
                    <input
                      id="setup-acp-model-provider"
                      value={form.acpModelProvider}
                      placeholder="openai"
                      onChange={(event) => setForm((current) => ({ ...current, acpModelProvider: event.target.value }))}
                      className={cn(INPUT_CLASS, "font-mono")}
                      {...DISABLE_TEXT_ASSIST_PROPS}
                    />
                  </div>
                ) : null}
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="setup-acp-env" className="text-xs font-medium text-foreground">
                    Environment variables <span className="font-normal text-faint">(optional, KEY=value per line)</span>
                  </label>
                  <textarea
                    id="setup-acp-env"
                    rows={2}
                    value={form.acpEnv}
                    placeholder="HTTPS_PROXY=http://127.0.0.1:7890"
                    onChange={(event) => setForm((current) => ({ ...current, acpEnv: event.target.value }))}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20"
                    {...DISABLE_TEXT_ASSIST_PROPS}
                  />
                </div>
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
                  onKeyDown={handleFetchEnter}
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
                  onKeyDown={handleFetchEnter}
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
                  disabled={!canFetch}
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
              {isCustom ? "Advanced (display name & proxy)" : "Advanced (display name, base URL & proxy)"}
            </button>
            {showAdvanced ? (
              <div className="flex flex-col gap-3">
                <div className={cn("grid gap-3", !isCustom && "sm:grid-cols-2")}>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="setup-provider-alias" className="text-xs font-medium text-foreground">
                      Display name
                    </label>
                    <input
                      id="setup-provider-alias"
                      value={form.displayName}
                      placeholder={defaultName}
                      onChange={(event) => setForm((current) => ({ ...current, displayName: event.target.value }))}
                      className={INPUT_CLASS}
                    />
                    <span className="text-xs text-faint">
                      Shown in Settings and model pickers. You can rename it anytime.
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
                {renderProxyFields()}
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
          <span data-slot="setup-footer-hint" className="text-xs text-faint">
            {footerHint}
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
