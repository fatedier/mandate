import { useRef, useState, type ReactNode } from "react";
import { Check as CheckIcon, ChevronLeft, MoreHorizontal, Trash2, X } from "lucide-react";
import { AcpQuotaProviderCard } from "@/components/AcpQuota";
import { RelativeTime } from "@/components/RelativeTime";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { CodexModelProviderOptionDto } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { API_KEY_PAGES, markLetter, providerTypeLabel } from "./provider-display";
import { PROVIDER_PROXY_MODE_OPTIONS, providerDisplayName, type ProviderCard, type ProviderForm } from "./provider-form";
import { ProviderMark } from "./ProviderMark";
import { BillingRow } from "./PriceField";
import { RemoveBlocked } from "./ProviderModels";
import { probeProviderModels } from "./settings-api";
import { CodexAuthBox } from "./settings-codex-auth";
import type { CodexLoginMode, CodexLoginSession } from "./codex-login-flow";
import { footerHasSomethingToSay, type SectionFooterState } from "./settings-config";
import { SecretField, SelectField, TextField } from "./settings-fields";
import { SettingRow } from "./SettingRow";
import { SectionFooterBar, SettingsSection } from "./SettingsSection";
import {
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  PROVIDER_SERVICE_TIER_OPTIONS,
  defaultAcpConfigForPreset,
  formatAcpArgs,
  parseAcpArgs,
  parseAcpEnv,
  reconcileAgyAppDataDirArgs,
  supportsAcpQuota,
  type AcpPreset
} from "@shared/settings";
import type { ProviderCheckState } from "./useProviderChecks";

/**
 * One provider's page: back to the list, its header (mark, name, type,
 * Check, the actions menu), the last check's answer, its connection, its
 * models (saved as they are changed), and the save bar while its connection,
 * or a provider not saved yet, has something to save.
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
  models,
  onBack,
  onCheck,
  onFormChange,
  onCodexLogin,
  onCodexCompleteCallback,
  onCodexCancelLogin,
  onCodexLogout,
  onRequestDelete,
  removeBlocked,
  planSuggested = false
}: {
  card: ProviderCard;
  footer: SectionFooterState;
  check: ProviderCheckState | undefined;
  busy: boolean;
  authBusy: boolean;
  authNotice: string;
  codexSession?: CodexLoginSession | null;
  canCodexAuth: boolean;
  /** The Models section. */
  models: ReactNode;
  onBack: () => void;
  onCheck: () => void;
  onFormChange: (form: ProviderForm) => void;
  onCodexLogin: (mode: CodexLoginMode) => void;
  onCodexCompleteCallback?: (callbackUrl: string) => void;
  onCodexCancelLogin?: () => void;
  onCodexLogout: () => void;
  onRequestDelete: () => void;
  /** What uses its models, when something does: it cannot be removed then. */
  removeBlocked: string | null;
  /** Its saved address looks like a plan's: Billing suggests it. */
  planSuggested?: boolean;
}) {
  const form = card.form;
  const isCodex = form.type === "codex";
  const isAcp = form.type === "acp";
  const isAcpCodex = isAcp && form.acpPreset === "codex";
  const providerId = form.originalName;
  const displayName = providerDisplayName(form);
  const checking = check?.phase === "checking";
  // A check reads the saved settings: changed ones are checked once saved.
  const checkWaits = card.baseline === null || connectionEdited(card);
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

  return (
    <div data-slot="provider-page" className="flex min-w-0 flex-col gap-4">
      <button
        type="button"
        // A 44px line of its own on a touch screen: a touch area grown from
        // the text reached into the section tabs above.
        className="inline-flex items-center gap-1 self-start text-xs text-chrome transition-colors hover:text-foreground pointer-coarse:min-h-11"
        onClick={onBack}
      >
        <ChevronLeft className="size-3.5" aria-hidden />
        Providers
      </button>

      <div className="flex min-w-0 items-center gap-3">
        <ProviderMark letter={markLetter(displayName)} size="lg" />
        <div className="min-w-0 flex-1">
          <h2 data-slot="provider-title" className="truncate text-base font-semibold leading-snug">{displayName}</h2>
          <p className="truncate text-2xs text-faint">{providerTypeLabel(form.type, form.acpPreset)}</p>
        </div>
        {isCodex ? null : (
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
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-chrome hover:text-foreground"
              aria-label="Provider actions"
              title="Provider actions"
            >
              <MoreHorizontal className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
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
      </div>

      {isCodex ? null : <CheckLine check={check} isAcp={isAcp} />}
      {isAcp &&
      providerId &&
      supportsAcpQuota({ preset: form.acpPreset, modelProvider: form.acpModelProvider }) &&
      !checkWaits ? (
        <AcpQuotaProviderCard providerName={providerId} />
      ) : null}

      <SettingsSection title="Connection" rows>
        <SettingRow label="Name" description="Display name shown across Settings, routes, and Activity.">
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
        ) : isAcp ? (
          <>
            <SettingRow label="Preset" description="Starts an isolated local ACP CLI session for agent threads and background jobs.">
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
                    acpModelProvider: defaults.modelProvider ?? ""
                  });
                }}
              />
            </SettingRow>
            <SettingRow label="Command" description="Executable name on PATH or absolute path.">
              <TextField
                ariaLabel="ACP command"
                value={form.acpCommand}
                mono
                onChange={(acpCommand) => onFormChange({ ...form, acpCommand })}
              />
            </SettingRow>
            <SettingRow label="Arguments" description="Space-separated flags passed to the ACP command.">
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
                  description="Provider id from ~/.codex/config.toml (default openai). Add multiple entries to use different Codex providers in routes."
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
                description="Relative folder under ~/.gemini/ with strict tool permissions so built-in CLI tools stay blocked."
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
              description="Optional non-sensitive KEY=VALUE lines passed to the CLI (do not store API keys or secrets here)."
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
            {form.type === "kilo" ? (
              <SettingRow label="Organization ID">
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
            <SettingRow
              label="Proxy"
              description="Route this provider's requests through a specific proxy, or bypass the system proxy."
            >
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
                description="Supports http://, https://, socks5://, and socks5h:// (optional user:pass@)."
                hint={
                  form.proxyAuthConfigured &&
                  card.baseline?.proxyMode === "custom" &&
                  form.proxy.trim() === card.baseline.proxy.trim() ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {form.clearProxyAuth
                          ? "Saved proxy credentials will be removed when you save."
                          : "Saved proxy credentials are kept — include user:pass@ in the URL to replace them."}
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

      {models}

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
