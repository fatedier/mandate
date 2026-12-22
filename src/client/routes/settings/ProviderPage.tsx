import { useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Check as CheckIcon, ChevronLeft, MoreHorizontal, Trash2, X } from "lucide-react";
import { AcpQuotaProviderCard, AcpQuotaRailText } from "@/components/AcpQuota";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import { PillTabs } from "@/components/PillTabs";
import { RelativeTime } from "@/components/RelativeTime";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { AcpProviderQuotaEntry, CodexModelProviderOptionDto } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { API_KEY_PAGES, markLetter, providerTypeLabel } from "./provider-display";
import {
  PROVIDER_PROXY_MODE_OPTIONS,
  PROVIDER_STATUS_CHIP,
  parseProviderQuotaPausePercent,
  providerDisplayName,
  providerFormSupportsQuota,
  providerQuotaPauseError,
  providerStatus,
  resolveProviderProxyUpdate,
  type ProviderCard,
  type ProviderForm
} from "./provider-form";
import { ProviderMark } from "./ProviderMark";
import { BillingRow } from "./PriceField";
import { RemoveBlocked } from "./ProviderModels";
import { probeProviderModels } from "./settings-api";
import { CindyAuthBox } from "./settings-cindy-auth";
import { CodexAuthBox } from "./settings-codex-auth";
import type { CodexLoginMode, CodexLoginSession } from "./codex-login-flow";
import { footerHasSomethingToSay, type SectionFooterState } from "./settings-config";
import { SecretField, SelectField, TextField } from "./settings-fields";
import { SettingRow } from "./SettingRow";
import { SectionFooterBar, SettingsSection } from "./SettingsSection";
import { StatusChip } from "./SettingsStatus";
import {
  ACP_CODEX_CLIENT_NAME_MAX,
  ACP_CODEX_DEFAULT_CLIENT_NAME,
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  PROVIDER_SERVICE_TIER_OPTIONS,
  defaultAcpConfigForPreset,
  formatAcpArgs,
  isOpenCodeProviderType,
  isValidCodexClientName,
  parseAcpArgs,
  parseAcpEnv,
  providerSupportsOrganizationId,
  reconcileAgyAppDataDirArgs,
  supportsAcpQuota,
  type AcpPreset
} from "@shared/settings";
import type { ProviderCheckState } from "./useProviderChecks";

export type ProviderTab = "models" | "connection";

/** Moving a provider within its group of the list, from its menu. */
export type ProviderMove = { groupLabel: string; canMoveUp: boolean; canMoveDown: boolean; onMove: (delta: -1 | 1) => void };

/**
 * One provider's page, beside the list (or on its own, with a way back, on
 * a narrow screen): its header (mark, name, type, status, Check, the actions
 * menu), then two tabs — its models (saved as they are changed), and its
 * connection and billing with the last check's answer — and the save bar
 * while its connection, or a provider not saved yet, has something to save.
 * A provider not saved yet can be checked before its save: its key or
 * command lists its models, to pick from, without saving anything.
 */
export function ProviderPage({
  card,
  footer,
  check,
  busy,
  authBusy,
  authNotice,
  codexSession = null,
  canCodexAuth,
  canCindyAuth = false,
  models,
  onBack,
  onCheck,
  onFormChange,
  onCodexLogin,
  onCodexCompleteCallback,
  onCodexCancelLogin,
  onCodexLogout,
  onCindyPrepareAuth,
  onCindyAuthenticated,
  onCindySignedOut,
  onRequestDelete,
  removeBlocked,
  planSuggested = false,
  stacked,
  tab,
  onTabChange,
  move
}: {
  card: ProviderCard;
  footer: SectionFooterState;
  check: ProviderCheckState | undefined;
  busy: boolean;
  authBusy: boolean;
  authNotice: string;
  codexSession?: CodexLoginSession | null;
  canCodexAuth: boolean;
  canCindyAuth?: boolean;
  /** The Models section. */
  models: ReactNode;
  onBack: () => void;
  onCheck: () => void;
  onFormChange: (form: ProviderForm) => void;
  onCodexLogin: (mode: CodexLoginMode) => void;
  onCodexCompleteCallback?: (callbackUrl: string) => void;
  onCodexCancelLogin?: () => void;
  onCodexLogout: () => void;
  onCindyPrepareAuth?: () => Promise<string | null>;
  onCindyAuthenticated?: () => Promise<void> | void;
  onCindySignedOut?: () => Promise<void> | void;
  onRequestDelete: () => void;
  /** What uses its models, when something does: it cannot be removed then. */
  removeBlocked: string | null;
  /** Its saved address looks like a plan's: Billing suggests it. */
  planSuggested?: boolean;
  /** On its own (a narrow screen): a way back to the list. */
  stacked: boolean;
  tab: ProviderTab;
  onTabChange: (tab: ProviderTab) => void;
  /** Moving it in the list; none for a provider not saved yet. */
  move: ProviderMove | null;
}) {
  const form = card.form;
  const isCodex = form.type === "codex";
  const isCindy = form.type === "cindy";
  const isAcp = form.type === "acp";
  const isAcpCodex = isAcp && form.acpPreset === "codex";
  const supportsQuota = providerFormSupportsQuota(form);
  const providerId = form.originalName;
  const quotaEntry = useAcpQuotaStore((s) => (providerId ? s.byProvider[providerId] : undefined));
  const quotaThresholdError = supportsQuota ? providerQuotaPauseError(form.quotaPauseBelowPercent) : "";
  const parsedQuotaThreshold = supportsQuota && !quotaThresholdError
    ? parseProviderQuotaPausePercent(form.quotaPauseBelowPercent)
    : null;
  let cindyProxyOverride: string | undefined;
  let cindyProxyError: string | undefined;
  if (isCindy && card.baseline !== null) {
    try {
      cindyProxyOverride = resolveProviderProxyUpdate(form, card.baseline);
    } catch (err) {
      cindyProxyError = errorText(err);
    }
  }
  const displayName = providerDisplayName(form);
  const checking = check?.phase === "checking";
  // A saved provider's check reads its saved settings: changed ones are
  // checked once saved. One not saved yet is checked with what it has.
  const checkWaits = card.baseline !== null && connectionEdited(card);
  const chip = PROVIDER_STATUS_CHIP[providerStatus(card, check)];
  const [advancedOpenForForm, setAdvancedOpenForForm] = useState<string | null>(null);
  const advancedOpen = advancedOpenForForm === form.id;
  const trimmedClientName = form.acpClientName.trim();
  const clientNameError =
    isAcpCodex && trimmedClientName && !isValidCodexClientName(trimmedClientName)
      ? `Client ID must be 1–${ACP_CODEX_CLIENT_NAME_MAX} non-whitespace printable characters.`
      : "";
  const [codexDetect, setCodexDetect] = useState<{
    formId: string;
    providers: CodexModelProviderOptionDto[];
    busy: boolean;
    error: string | null;
  }>({ formId: form.id, providers: [], busy: false, error: null });
  const detectSeqRef = useRef(0);
  const codexProviders = codexDetect.formId === form.id ? codexDetect.providers : [];
  const detectingCodexProviders = codexDetect.formId === form.id && codexDetect.busy;
  const detectCodexError = codexDetect.formId === form.id ? codexDetect.error : null;

  const detectLocalCodexProviders = async () => {
    if (detectingCodexProviders) return;
    const targetFormId = form.id;
    const parsedEnv = parseAcpEnv(form.acpEnv);
    if (parsedEnv.error) {
      setCodexDetect({ formId: targetFormId, providers: [], busy: false, error: parsedEnv.error });
      return;
    }
    if (clientNameError) {
      setCodexDetect({ formId: targetFormId, providers: [], busy: false, error: clientNameError });
      return;
    }
    const seq = ++detectSeqRef.current;
    setCodexDetect((prev) => ({
      formId: targetFormId,
      providers: prev.formId === targetFormId ? prev.providers : [],
      busy: true,
      error: null
    }));
    try {
      const payload = await probeProviderModels({
        type: "acp",
        ...(providerId ? { providerName: providerId } : {}),
        acp: {
          preset: "codex",
          command: form.acpCommand.trim(),
          args: parseAcpArgs(form.acpArgs),
          modelProvider: form.acpModelProvider.trim(),
          clientName: trimmedClientName,
          env: parsedEnv.env
        }
      });
      if (detectSeqRef.current !== seq) return;
      if (payload.failure) {
        setCodexDetect({ formId: targetFormId, providers: [], busy: false, error: payload.failure.message });
      } else if (payload.codexProviders && payload.codexProviders.length > 0) {
        setCodexDetect({ formId: targetFormId, providers: payload.codexProviders, busy: false, error: null });
      } else {
        setCodexDetect({
          formId: targetFormId,
          providers: [{ id: ACP_CODEX_DEFAULT_MODEL_PROVIDER, name: "OpenAI", isDefault: true }],
          busy: false,
          error: null
        });
      }
    } catch (err) {
      if (detectSeqRef.current !== seq) return;
      setCodexDetect({ formId: targetFormId, providers: [], busy: false, error: errorText(err) });
    }
  };

  const checkButton = isCodex || isCindy ? null : (
    // Waiting for a save, the button says so itself: a title on a
    // disabled button shows to no pointer and no touch.
    <Button
      variant="outline"
      size="xs"
      disabled={checking || checkWaits}
      onClick={onCheck}
    >
      {checking ? "Checking…" : checkWaits ? "Save to check" : "Check"}
    </Button>
  );

  const actionsMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-chrome hover:text-foreground"
          aria-label="Provider actions"
          title="Provider actions"
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {move ? (
          <>
            <DropdownMenuLabel className="text-2xs font-normal text-faint">In {move.groupLabel}</DropdownMenuLabel>
            <DropdownMenuItem disabled={busy || !move.canMoveUp} onSelect={() => move.onMove(-1)}>
              <ArrowUp className="h-4 w-4" />
              Move up
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy || !move.canMoveDown} onSelect={() => move.onMove(1)}>
              <ArrowDown className="h-4 w-4" />
              Move down
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem
          variant="destructive"
          disabled={busy || removeBlocked !== null}
          onSelect={() => { if (!busy && removeBlocked === null) onRequestDelete(); }}
        >
          <Trash2 className="h-4 w-4" />
          Remove provider…
        </DropdownMenuItem>
        {removeBlocked ? <RemoveBlocked>{removeBlocked}</RemoveBlocked> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div data-slot="provider-page" className="flex min-w-0 flex-col gap-4">
      {stacked ? (
        <div data-slot="provider-mobile-bar" className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="hit relative -ml-1.5 inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-chrome transition-colors hover:bg-sel hover:text-foreground"
            onClick={onBack}
          >
            <ChevronLeft className="size-4" aria-hidden />
            <span>Providers</span>
          </button>
          <div className="flex shrink-0 items-center gap-1.5 pointer-coarse:gap-2">
            {checkButton}
            {actionsMenu}
          </div>
        </div>
      ) : null}

      <div className="flex min-w-0 items-center gap-3">
        <ProviderMark letter={markLetter(displayName)} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <h2 data-slot="provider-title" className="truncate text-base font-semibold leading-snug">{displayName}</h2>
            <StatusChip tone={chip.tone} label={chip.label} className="shrink-0" />
            {card.baseline && providerId ? <AcpQuotaRailText providerName={providerId} /> : null}
          </div>
          <p className="truncate text-2xs text-faint">{providerTypeLabel(form.type, form.acpPreset)}</p>
        </div>
        {!stacked ? (
          <>
            {checkButton}
            {actionsMenu}
          </>
        ) : null}
      </div>

      <PillTabs
        items={[
          {
            id: "models" as const,
            label: "Models",
            count: (() => {
              const total = form.models.length;
              const enabled = form.models.filter((model) => model.enabled !== false).length;
              return enabled < total ? `${enabled}/${total}` : total;
            })()
          },
          { id: "connection" as const, label: "Connection" }
        ]}
        value={tab}
        onChange={onTabChange}
        aria-label={`${displayName} settings`}
      />

      <div
        data-slot="provider-models-panel"
        hidden={tab !== "models"}
        className={cn("@container overflow-hidden rounded-lg border border-border-soft bg-panel", tab !== "models" && "hidden")}
      >
        {models}
      </div>
      {tab === "connection" ? (
      <div className="flex min-w-0 flex-col gap-4">
      {isCodex || isCindy ? null : <CheckLine check={check} isAcp={isAcp} />}
      {providerId &&
      !checkWaits &&
      ((isAcp && supportsAcpQuota({ preset: form.acpPreset, modelProvider: form.acpModelProvider })) ||
        (form.type === "opencode-go" && form.configured)) ? (
        <AcpQuotaProviderCard providerName={providerId} displayName={displayName} thresholdPercent={parsedQuotaThreshold} />
      ) : null}

      <SettingsSection title="Connection" rows>
        <SettingRow label="Name">
          <TextField
            ariaLabel="Provider name"
            value={form.name}
            onChange={(next) => onFormChange({ ...form, name: next })}
          />
        </SettingRow>
        {isCodex ? (
          <>
            <SettingRow
              label="Account"
              description={authNotice || undefined}
              fit="auto"
              stacked={Boolean(codexSession)}
            >
              <CodexAuthBox
                auth={form.auth}
                busy={authBusy}
                canAuth={canCodexAuth}
                session={codexSession}
                onLogin={onCodexLogin}
                onSubmitCallback={onCodexCompleteCallback}
                onCancelLogin={onCodexCancelLogin}
                onLogout={onCodexLogout}
              />
            </SettingRow>
            <SettingRow label="Service tier">
              <SelectField
                ariaLabel="Service tier"
                value={form.serviceTier}
                options={PROVIDER_SERVICE_TIER_OPTIONS}
                onChange={(serviceTier) => onFormChange({ ...form, serviceTier })}
              />
            </SettingRow>
          </>
        ) : isCindy ? (
          <SettingRow
            label="Account"
            description={authNotice || undefined}
            fit="auto"
            stacked
          >
            <CindyAuthBox
              key={form.id}
              providerName={providerId}
              auth={form.cindyAuth}
              busy={authBusy}
              canAuth={canCindyAuth}
              thresholdPercent={parsedQuotaThreshold}
              proxyOverride={cindyProxyOverride}
              proxyError={cindyProxyError}
              onPrepareAuth={onCindyPrepareAuth}
              onAuthenticated={() => onCindyAuthenticated?.()}
              onSignedOut={() => onCindySignedOut?.()}
            />
          </SettingRow>
        ) : isAcp ? (
          <>
            <SettingRow label="Preset">
              <SelectField
                ariaLabel="ACP preset"
                value={form.acpPreset}
                options={[
                  { value: "codex", label: "Codex CLI (app-server)" },
                  { value: "grok", label: "Grok CLI (grok)" },
                  { value: "agy", label: "Antigravity (agy)" },
                  { value: "droid", label: "Factory Droid (droid)" },
                  { value: "custom", label: "Custom ACP CLI" }
                ]}
                onChange={(next) => {
                  const preset = next as AcpPreset;
                  const defaults = defaultAcpConfigForPreset(preset);
                  detectSeqRef.current++;
                  setCodexDetect({ formId: form.id, providers: [], busy: false, error: null });
                  onFormChange({
                    ...form,
                    acpPreset: preset,
                    acpCommand: defaults.command,
                    acpArgs: formatAcpArgs(defaults.args),
                    acpAppDataDir: defaults.appDataDir ?? "",
                    acpModelProvider: defaults.modelProvider ?? "",
                    acpClientName: defaults.clientName ?? ""
                  });
                }}
              />
            </SettingRow>
            <SettingRow label="Command" description="Executable name or path.">
              <TextField
                ariaLabel="ACP command"
                value={form.acpCommand}
                mono
                onChange={(acpCommand) => onFormChange({ ...form, acpCommand })}
              />
            </SettingRow>
            <SettingRow label="Arguments" description="Space-separated flags.">
              <TextField
                ariaLabel="ACP arguments"
                value={form.acpArgs}
                mono
                onChange={(acpArgs) => onFormChange({ ...form, acpArgs })}
              />
            </SettingRow>
            {isAcpCodex ? (
              <>
                <SettingRow
                  label="Codex provider"
                  description="Provider ID from ~/.codex/config.toml (default: openai)."
                  stacked
                >
                  <div className="flex min-w-0 flex-col gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <TextField
                          ariaLabel="Codex model provider"
                          value={form.acpModelProvider}
                          placeholder={ACP_CODEX_DEFAULT_MODEL_PROVIDER}
                          mono
                          onChange={(acpModelProvider) => onFormChange({ ...form, acpModelProvider })}
                        />
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="shrink-0"
                        disabled={detectingCodexProviders || !form.acpCommand.trim()}
                        onClick={() => void detectLocalCodexProviders()}
                      >
                        {detectingCodexProviders ? "Detecting…" : "Detect"}
                      </Button>
                    </div>
                    {codexProviders.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pointer-coarse:gap-2.5" data-slot="codex-provider-picks">
                        {codexProviders.map((item) => {
                          const active =
                            (form.acpModelProvider.trim() || ACP_CODEX_DEFAULT_MODEL_PROVIDER) === item.id;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              aria-pressed={active}
                              onClick={() => onFormChange({ ...form, acpModelProvider: item.id })}
                              className={cn(
                                // `hit` expands a touch-only `::after` overlay, so the pill must stay `relative`
                                // (and tall/spaced enough on coarse pointers to keep sibling targets disjoint).
                                "hit relative inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-2xs transition-colors pointer-coarse:min-h-9 pointer-coarse:px-3",
                                active
                                  ? "border-foreground/30 bg-sel font-medium text-foreground"
                                  : "border-border bg-background text-muted-foreground hover:bg-sel hover:text-foreground"
                              )}
                            >
                              <span>{item.id}</span>
                              {item.name && item.name.toLowerCase() !== item.id.toLowerCase() ? (
                                <span className="font-sans text-chrome">· {item.name}</span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    {detectCodexError ? (
                      <p className="text-2xs text-destructive">{detectCodexError}</p>
                    ) : null}
                  </div>
                </SettingRow>
                <SettingRow label="Service tier">
                  <SelectField
                    ariaLabel="Service tier"
                    value={form.serviceTier}
                    options={PROVIDER_SERVICE_TIER_OPTIONS}
                    onChange={(serviceTier) => onFormChange({ ...form, serviceTier })}
                  />
                </SettingRow>
              </>
            ) : null}
            {form.acpPreset === "agy" ? (
              <SettingRow
                label="Isolated data dir"
                description="Subfolder under ~/.gemini/ (blocks built-in CLI tools)."
              >
                <TextField
                  ariaLabel="ACP app data directory"
                  value={form.acpAppDataDir}
                  mono
                  onChange={(acpAppDataDir) => {
                    const nextArgs = acpAppDataDir.trim()
                      ? formatAcpArgs(reconcileAgyAppDataDirArgs(parseAcpArgs(form.acpArgs), acpAppDataDir))
                      : form.acpArgs;
                    onFormChange({ ...form, acpAppDataDir, acpArgs: nextArgs });
                  }}
                />
              </SettingRow>
            ) : null}
            <SettingRow
              label="Environment"
              description="KEY=VALUE lines (no secrets)."
              stacked
            >
              <textarea
                className="min-h-20 w-full resize-y rounded-md border border-border bg-background px-3 py-2 font-mono text-xs leading-relaxed outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50"
                aria-label="ACP environment"
                value={form.acpEnv}
                placeholder={"HTTPS_PROXY=http://127.0.0.1:7890\nNO_PROXY=127.0.0.1,localhost"}
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => onFormChange({ ...form, acpEnv: event.target.value })}
              />
            </SettingRow>
          </>
        ) : (
          <>
            <SettingRow label="API key">
              <SecretField
                configured={form.configured}
                value={form.apiKey}
                clear={form.clearApiKey}
                getKeyUrl={API_KEY_PAGES[form.type]}
                onValueChange={(apiKey) => onFormChange({ ...form, apiKey })}
                onClearChange={(clearApiKey) => onFormChange({ ...form, clearApiKey })}
              />
            </SettingRow>
            <SettingRow label="Base URL">
              <TextField
                ariaLabel="Base URL"
                value={form.baseURL}
                mono
                onChange={(baseURL) => onFormChange({ ...form, baseURL })}
              />
            </SettingRow>
            {providerSupportsOrganizationId(form.type) ? (
              <SettingRow
                label="Organization ID"
                description={isOpenCodeProviderType(form.type) ? "Optional workspace or team organization ID." : undefined}
              >
                <TextField
                  ariaLabel="Organization ID"
                  value={form.organizationId}
                  mono
                  onChange={(organizationId) => onFormChange({ ...form, organizationId })}
                />
              </SettingRow>
            ) : null}
          </>
        )}
        {!isAcp ? (
          <>
            <SettingRow label="Proxy">
              <SelectField
                ariaLabel="Proxy mode"
                value={form.proxyMode}
                options={PROVIDER_PROXY_MODE_OPTIONS}
                onChange={(proxyMode) => onFormChange({ ...form, proxyMode, clearProxyAuth: false })}
              />
            </SettingRow>
            {form.proxyMode === "custom" ? (
              <SettingRow
                label="Proxy URL"
                description="http://, https://, socks5://, or socks5h:// (optional user:pass@)."
                hint={
                  form.proxyAuthConfigured &&
                  card.baseline?.proxyMode === "custom" &&
                  form.proxy.trim() === card.baseline.proxy.trim() ? (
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
                        onClick={() => onFormChange({ ...form, clearProxyAuth: !form.clearProxyAuth })}
                      >
                        {form.clearProxyAuth ? "Keep credentials" : "Remove credentials"}
                      </Button>
                    </div>
                  ) : undefined
                }
              >
                <TextField
                  ariaLabel="Proxy URL"
                  value={form.proxy}
                  mono
                  placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
                  onChange={(proxy) => onFormChange({ ...form, proxy, clearProxyAuth: false })}
                />
              </SettingRow>
            ) : null}
          </>
        ) : null}
        <BillingRow billing={form.billing} planSuggested={planSuggested} onChange={(billing) => onFormChange({ ...form, billing })} />
      </SettingsSection>

      {supportsQuota ? (
        <QuotaProtectionSection
          value={form.quotaPauseBelowPercent}
          error={quotaThresholdError}
          parsed={parsedQuotaThreshold}
          quotaEntry={quotaEntry}
          disabled={busy}
          onChange={(quotaPauseBelowPercent) => onFormChange({ ...form, quotaPauseBelowPercent })}
        />
      ) : null}

      {isAcpCodex ? (
        <SettingsSection
          title="Advanced"
          collapse={{
            open: advancedOpen,
            onToggle: () => setAdvancedOpenForForm((current) => (current === form.id ? null : form.id))
          }}
          summary={
            <span className="font-mono text-2xs text-faint">
              Client ID: {trimmedClientName || ACP_CODEX_DEFAULT_CLIENT_NAME}
            </span>
          }
          rows
        >
          <SettingRow
            label="Client ID"
            description={`Sent as clientInfo.name (default: ${ACP_CODEX_DEFAULT_CLIENT_NAME}).`}
            hint={clientNameError ? <span className="text-destructive">{clientNameError}</span> : undefined}
          >
            <TextField
              ariaLabel="Codex client ID"
              value={form.acpClientName}
              placeholder={ACP_CODEX_DEFAULT_CLIENT_NAME}
              mono
              onChange={(acpClientName) => onFormChange({ ...form, acpClientName })}
            />
          </SettingRow>
        </SettingsSection>
      ) : null}

      </div>
      ) : null}

      {footerHasSomethingToSay(footer) ? (
        // Sticks to the bottom of the settings scroller, so Save is in reach
        // wherever the edit was made.
        <div
          data-slot="provider-save-bar"
          className={cn(
            "sticky bottom-0 z-10 overflow-hidden rounded-lg border bg-panel",
            footer.dirty ? "border-status-review/45" : "border-border-soft"
          )}
        >
          <SectionFooterBar footer={footer} />
        </div>
      ) : null}
    </div>
  );
}

/** Default low-quota auto-pause threshold for a quota-capable subscription provider. */
const QUOTA_PRESET_PERCENTS = [10, 15, 20, 30] as const;

function QuotaProtectionSection({
  value,
  error,
  parsed,
  quotaEntry,
  disabled,
  onChange
}: {
  value: string;
  error: string;
  parsed: number | null;
  quotaEntry: AcpProviderQuotaEntry | undefined;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const buckets = quotaEntry?.status === "ok" ? quotaEntry.buckets : [];
  const lowest = buckets.reduce<(typeof buckets)[number] | null>(
    (min, bucket) => (!min || bucket.remainingPercent < min.remainingPercent ? bucket : min),
    null
  );
  const triggered = parsed !== null && lowest !== null && lowest.remainingPercent < parsed;

  const statusLine = error ? (
    <span className="text-destructive">{error}</span>
  ) : parsed === null ? (
    <span>Off (per-model overrides still apply).</span>
  ) : lowest === null ? (
    quotaEntry?.status === "ok" && quotaEntry.balance?.kind === "personal" ? (
      <span>Applies only to percentage quota windows (not personal credit balances).</span>
    ) : (
      <span>Pauses models below {parsed}% once quota is fetched.</span>
    )
  ) : triggered ? (
    <span className="text-meter-warn-fg">
      Triggered: {lowest.name} at {lowest.remainingPercent}% (&lt; {parsed}%).
    </span>
  ) : (
    <span>
      Lowest: {lowest.name} {lowest.remainingPercent}% (≥ {parsed}%).
    </span>
  );

  return (
    <SettingsSection title="Quota protection" rows>
      <SettingRow
        label="Auto-pause below"
        description="Pause models and use fallbacks below this remaining quota %. Overridable per model."
        hint={statusLine}
      >
        <div data-slot="provider-quota-protection" className="flex flex-col items-end gap-1.5 max-sm:items-start">
          <div className="flex items-center gap-1.5">
            <div className="w-20">
              <TextField
                ariaLabel="Auto-pause below percent"
                value={value}
                placeholder="Off"
                mono
                disabled={disabled}
                onChange={(next) => onChange(next.replace(/[^\d]/g, "").slice(0, 2))}
              />
            </div>
            <span className="text-xs text-faint">%</span>
          </div>
          <div className="flex flex-wrap gap-1 pointer-coarse:gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange("")}
              className={cn(
                "hit relative inline-flex h-7 items-center justify-center rounded border px-2 text-2xs transition-colors pointer-coarse:min-w-9 pointer-coarse:px-2.5",
                value.trim() === ""
                  ? "border-status-review/70 bg-status-review/10 font-medium text-foreground"
                  : "border-border-soft bg-panel text-muted-foreground hover:bg-sel hover:text-foreground"
              )}
            >
              Off
            </button>
            {QUOTA_PRESET_PERCENTS.map((pct) => {
              const active = parsed === pct;
              return (
                <button
                  key={pct}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange(String(pct))}
                  className={cn(
                    "hit relative inline-flex h-7 items-center justify-center rounded border px-2 text-2xs tabular-nums transition-colors pointer-coarse:min-w-9 pointer-coarse:px-2.5",
                    active
                      ? "border-status-review/70 bg-status-review/10 font-medium text-foreground"
                      : "border-border-soft bg-panel text-muted-foreground hover:bg-sel hover:text-foreground"
                  )}
                >
                  {pct}%
                </button>
              );
            })}
          </div>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

/** The last check's answer, under the header; nothing before one. A check
 *  with no key to use says so plainly, neither ready nor failed (Check
 *  otherwise looked like it did nothing). */
function CheckLine({ check, isAcp }: { check: ProviderCheckState | undefined; isAcp: boolean }) {
  if (check?.phase !== "done") return null;
  if (check.check.result === "unchecked") {
    if (check.check.reason !== "no-key" && check.check.reason !== "no-command") return null;
    return (
      <p data-slot="provider-check" className="rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-muted-foreground">
        {check.check.reason === "no-command" ? "Not checked — no command is saved." : "Not checked — no API key is saved."}
      </p>
    );
  }
  const result = check.check;
  const ready = result.result === "ready";
  return (
    <p
      data-slot="provider-check"
      className={cn(
        "flex items-start gap-2 rounded-md px-3 py-2 text-xs leading-relaxed",
        ready ? "bg-live/10 text-live" : "bg-destructive/10 text-destructive"
      )}
    >
      {ready ? <CheckIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden /> : <X className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
      <span className="min-w-0 break-words">
        {result.result === "ready" ? (
          <>
            Ready — {isAcp ? "the CLI works" : "the key works"} and {result.modelCount} {result.modelCount === 1 ? "model is" : "models are"} listed. Checked{" "}
            <RelativeTime value={result.checkedAt} />.
          </>
        ) : (
          <>
            Check failed — {/[.!?…]$/.test(result.message) ? result.message : `${result.message}.`} Checked{" "}
            <RelativeTime value={result.checkedAt} />.
          </>
        )}
      </span>
    </p>
  );
}

/** Whether the settings a check depends on differ from the saved ones. */
function connectionEdited(card: ProviderCard): boolean {
  const { form, baseline } = card;
  if (!baseline) return true;
  if (form.type === "acp") {
    return (
      form.acpPreset !== baseline.acpPreset ||
      form.acpCommand !== baseline.acpCommand ||
      form.acpArgs !== baseline.acpArgs ||
      form.acpAppDataDir !== baseline.acpAppDataDir ||
      form.acpModelProvider !== baseline.acpModelProvider ||
      form.acpClientName !== baseline.acpClientName ||
      form.acpEnv !== baseline.acpEnv
    );
  }
  return (
    form.apiKey.trim() !== "" ||
    form.clearApiKey ||
    form.baseURL !== baseline.baseURL ||
    form.organizationId !== baseline.organizationId ||
    form.proxyMode !== baseline.proxyMode ||
    (form.proxyMode === "custom" && form.proxy.trim() !== baseline.proxy.trim()) ||
    (form.proxyMode === "custom" && form.clearProxyAuth)
  );
}
