import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Building2, Check, Copy, ExternalLink, LogIn, LogOut, RefreshCw, Search, ShieldCheck, Smartphone, User } from "lucide-react";
import { CindyQuotaBody } from "@/components/AcpQuota";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { copyTextToClipboard } from "@/lib/clipboard";
import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { cn } from "@/lib/utils";
import { errorText } from "@shared/error-text";
import type {
  CindyAccountOptionDto,
  CindyAuthProvidersDto,
  CindyBalanceDto,
  CindyLoginStatusDto,
  CindySocialProvider,
  CindySsoDiscoveryDto
} from "@shared/api-contracts";
import type { CindyAuthRealm, CindyAuthSettings } from "@shared/settings";
import {
  cancelCindyBrowserLogin,
  discoverCindySso,
  fetchCindyAuthProviders,
  fetchCindyBalance,
  getCindyBrowserLoginStatus,
  logoutCindy,
  selectCindyAccount,
  sendCindyPhoneCode,
  startCindyBrowserLogin,
  verifyCindyPhoneCode,
  verifyCindySso
} from "./settings-api";

type AuthModeTab = "personal" | "sso";

type SignInStep =
  | { kind: "choose" }
  | {
      kind: "pending";
      requestId: string;
      url: string;
      label: string;
      cancelling: boolean;
      finishing: boolean;
    }
  | {
      kind: "select_account";
      sessionId: string;
      accounts: CindyAccountOptionDto[];
    }
  | {
      kind: "sso_verification";
      sessionId: string;
      channel: "email" | "sms";
      targetMasked: string;
      codeSent: boolean;
    };

interface BalanceState {
  key: string;
  balance: CindyBalanceDto | null;
  error: string | null;
  refreshing: boolean;
}

const DEFAULT_PROVIDERS_BY_REALM: Record<CindyAuthRealm, CindyAuthProvidersDto> = {
  cn: { region: "cn", phone: true, email: false, social: ["wechat", "apple"], emailRequiresCaptcha: false },
  global: { region: "global", phone: false, email: true, social: ["google", "apple"], emailRequiresCaptcha: true }
};

const SOCIAL_LABELS: Record<CindySocialProvider, string> = {
  wechat: "WeChat",
  google: "Google",
  apple: "Apple"
};

const REALM_LABELS: Record<CindyAuthRealm, string> = {
  cn: "China",
  global: "Global"
};

const INPUT_CLASS =
  "h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:h-9";

function CindyBalanceCard({
  providerName,
  balanceKey,
  state,
  thresholdPercent,
  onRefresh
}: {
  providerName: string;
  balanceKey: string;
  state: BalanceState;
  thresholdPercent?: number | null;
  onRefresh: () => void;
}) {
  const loading = state.key !== balanceKey || state.refreshing;
  const balance = state.key === balanceKey ? state.balance : null;
  const error = state.key === balanceKey ? state.error : null;

  return (
    <div
      data-slot="cindy-balance"
      data-provider={providerName}
      className="flex flex-col gap-2 rounded-lg border border-border-soft bg-panel p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {balance?.kind === "org" ? "Organization quota" : "Account balance"}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onRefresh}
          disabled={loading}
          aria-label="Refresh balance"
        >
          <RefreshCw className={cn("size-3", loading && "animate-spin")} />
          <span>{loading ? "Refreshing…" : "Refresh"}</span>
        </Button>
      </div>

      {error ? (
        <p className="text-muted-foreground">Balance unavailable: {error}</p>
      ) : !balance ? (
        <p className="text-muted-foreground">Loading balance…</p>
      ) : (
        <CindyQuotaBody balance={balance} columns={2} thresholdPercent={thresholdPercent} />
      )}
    </div>
  );
}

/** Focused modal sign-in flow for one Cindy provider. Closing cancels any
 *  uncommitted browser attempt on the server; committed sign-ins finish
 *  refreshing settings server-side and notify `onAuthenticated`. */
function CindySignInDialog({
  open,
  sessionId,
  configured,
  providerName,
  initialRealm,
  proxyOverride,
  proxyError,
  pollIntervalMs = 1200,
  onClose,
  onAuthenticated
}: {
  open: boolean;
  sessionId: number;
  configured: boolean;
  providerName: string;
  initialRealm: CindyAuthRealm;
  proxyOverride?: string;
  proxyError?: string;
  pollIntervalMs?: number;
  onClose: () => void;
  onAuthenticated: () => Promise<void> | void;
}) {
  const [modeTab, setModeTab] = useState<AuthModeTab>("personal");
  const [realm, setRealm] = useState<CindyAuthRealm>(initialRealm);
  const [providersByRealm, setProvidersByRealm] = useState<Partial<Record<CindyAuthRealm, CindyAuthProvidersDto>>>({});
  const [step, setStep] = useState<SignInStep>({ kind: "choose" });
  const [phone, setPhone] = useState("");
  const [phoneCode, setPhoneCode] = useState("");
  const [phoneCodeSent, setPhoneCodeSent] = useState(false);
  const [phoneCooldown, setPhoneCooldown] = useState(0);
  const [ssoOrgInput, setSsoOrgInput] = useState("");
  const [ssoDiscovery, setSsoDiscovery] = useState<CindySsoDiscoveryDto | null>(null);
  const [ssoVerifyCode, setSsoVerifyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const attemptGenRef = useRef(0);
  const completedSessionsRef = useRef(new Set<number>());
  const pendingRequestIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onAuthRef = useRef(onAuthenticated);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onAuthRef.current = onAuthenticated;
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    pendingRequestIdRef.current = step.kind === "pending" ? step.requestId : null;
  }, [step]);

  // Cancel any uncommitted browser login if this dialog unmounts unexpectedly.
  useEffect(() => () => {
    attemptGenRef.current += 1;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    const activeReq = pendingRequestIdRef.current;
    if (activeReq) {
      void cancelCindyBrowserLogin(activeReq).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (phoneCooldown <= 0) return;
    const timer = setTimeout(() => setPhoneCooldown((prev) => (prev > 1 ? prev - 1 : 0)), 1000);
    return () => clearTimeout(timer);
  }, [phoneCooldown]);

  useEffect(() => {
    if (!open || modeTab !== "personal" || providersByRealm[realm]) return;
    let active = true;
    void fetchCindyAuthProviders(realm, providerName)
      .then((dto) => {
        if (active) setProvidersByRealm((prev) => ({ ...prev, [realm]: dto }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, modeTab, realm, providerName, providersByRealm]);

  const resetDialogState = useCallback(() => {
    pendingRequestIdRef.current = null;
    setStep({ kind: "choose" });
    setPhoneCode("");
    setPhoneCodeSent(false);
    setSsoDiscovery(null);
    setSsoVerifyCode("");
    setError(null);
    setBusy(false);
  }, []);

  const notifyAuthenticatedForSession = useCallback(async (targetSession: number) => {
    if (completedSessionsRef.current.has(targetSession)) return;
    completedSessionsRef.current.add(targetSession);
    await onAuthRef.current();
  }, []);

  const applyLoginStatus = useCallback(async (status: CindyLoginStatusDto, targetSession: number) => {
    pendingRequestIdRef.current = null;
    if (status.status === "authenticated") {
      if (completedSessionsRef.current.has(targetSession)) return;
      completedSessionsRef.current.add(targetSession);
      attemptGenRef.current += 1;
      resetDialogState();
      onCloseRef.current();
      await onAuthRef.current();
      return;
    }
    if (status.status === "select_account") {
      setStep({ kind: "select_account", sessionId: status.sessionId, accounts: status.accounts });
      setError(null);
      return;
    }
    if (status.status === "sso_verification") {
      setStep({
        kind: "sso_verification",
        sessionId: status.sessionId,
        channel: status.channel,
        targetMasked: status.targetMasked,
        codeSent: false
      });
      setSsoVerifyCode("");
      setError(null);
      return;
    }
    if (status.status === "failed") {
      setStep({ kind: "choose" });
      if (!status.cancelled) setError(status.error || "Cindy sign-in failed.");
    }
  }, [resetDialogState]);

  // If a settings SSE refresh marks this provider configured while the modal is
  // open (or while a dismissed committed login is finishing in the background),
  // finish cleanly without cancelling the server session or leaving stale state.
  const hasActiveFlow = open || (step.kind === "pending" && step.finishing);
  useEffect(() => {
    if (!configured || !hasActiveFlow || completedSessionsRef.current.has(sessionId)) return;
    completedSessionsRef.current.add(sessionId);
    attemptGenRef.current += 1;
    pendingRequestIdRef.current = null;
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      resetDialogState();
      onCloseRef.current();
      await onAuthRef.current();
    });
    return () => {
      active = false;
    };
  }, [configured, hasActiveFlow, sessionId, resetDialogState]);

  // Poll pending browser sign-in while this modal is open, or in the background
  // if a committed login is already finishing after the user dismissed the modal.
  const pendingRequestId =
    !configured && step.kind === "pending" && (open || step.finishing) ? step.requestId : null;
  useEffect(() => {
    if (!pendingRequestId) return;
    const gen = attemptGenRef.current;
    const targetSession = sessionId;
    const controller = new AbortController();
    let active = true;

    void (async () => {
      let consecutiveFailures = 0;
      while (active && !controller.signal.aborted && attemptGenRef.current === gen) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollIntervalMs);
          controller.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (!active || controller.signal.aborted || attemptGenRef.current !== gen) return;
        try {
          const status = await getCindyBrowserLoginStatus(pendingRequestId, controller.signal);
          consecutiveFailures = 0;
          if (!active || controller.signal.aborted || attemptGenRef.current !== gen) return;
          setError((prev) => (prev ? null : prev));
          if (status.status !== "pending") {
            await applyLoginStatus(status, targetSession);
            return;
          }
        } catch (err) {
          if (!active || controller.signal.aborted || attemptGenRef.current !== gen) return;
          consecutiveFailures += 1;
          if (consecutiveFailures < 5) continue;
          const cancelRes = await cancelCindyBrowserLogin(pendingRequestId).catch(() => null);
          if (!active || controller.signal.aborted || attemptGenRef.current !== gen) return;
          if (cancelRes && (cancelRes.cancelled || cancelRes.notFound)) {
            pendingRequestIdRef.current = null;
            setStep({ kind: "choose" });
            setError(errorText(err));
            return;
          }
          if (cancelRes?.status && cancelRes.status.status !== "pending") {
            await applyLoginStatus(cancelRes.status, targetSession);
            return;
          }
          // Keep observing until either a terminal status or confirmed cancellation arrives:
          // `cancelRes === null` means the disconnect prevented confirming cancel, and
          // `cancelled: false` means sign-in already committed and is finishing sync.
          consecutiveFailures = 0;
          if (cancelRes) {
            setError(null);
            setStep((prev) =>
              prev.kind === "pending" && prev.requestId === pendingRequestId
                ? { ...prev, cancelling: false, finishing: true }
                : prev
            );
          } else {
            setError(errorText(err));
          }
          continue;
        }
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [pendingRequestId, pollIntervalMs, sessionId, applyLoginStatus]);

  const cancelPendingAndMaybeClose = async (closeAfter: boolean) => {
    if (step.kind !== "pending") {
      if (closeAfter) {
        attemptGenRef.current += 1;
        resetDialogState();
        onClose();
      }
      return;
    }
    if (step.finishing) {
      // Never trap the user inside the modal once sign-in is committed; closing
      // lets polling finish in the background without cancelling credentials.
      if (closeAfter) onClose();
      return;
    }
    if (step.cancelling) return;
    const gen = attemptGenRef.current;
    const targetSession = sessionId;
    const requestId = step.requestId;
    setStep((prev) => (prev.kind === "pending" && prev.requestId === requestId ? { ...prev, cancelling: true } : prev));
    try {
      const res = await cancelCindyBrowserLogin(requestId);
      if (attemptGenRef.current !== gen) return;
      if (res.cancelled || res.notFound) {
        pendingRequestIdRef.current = null;
        if (closeAfter) {
          attemptGenRef.current += 1;
          resetDialogState();
          onClose();
        } else {
          setStep({ kind: "choose" });
        }
        return;
      }
      if (res.status && res.status.status !== "pending") {
        await applyLoginStatus(res.status, targetSession);
        return;
      }
      // Server refused cancel because sign-in already committed and is finishing sync.
      setStep((prev) =>
        prev.kind === "pending" && prev.requestId === requestId
          ? { ...prev, cancelling: false, finishing: true }
          : prev
      );
    } catch (err) {
      if (attemptGenRef.current !== gen) return;
      if (closeAfter) {
        // Never trap the user in an undismissible modal if cancel fails while offline.
        attemptGenRef.current += 1;
        resetDialogState();
        onClose();
        return;
      }
      setStep((prev) =>
        prev.kind === "pending" && prev.requestId === requestId ? { ...prev, cancelling: false } : prev
      );
      setError(errorText(err));
    }
  };

  const checkProxy = (): boolean => {
    if (proxyError) {
      setError(proxyError);
      return false;
    }
    return true;
  };

  const handleSendPhoneCode = async () => {
    if (busy || !phone.trim() || phoneCooldown > 0 || !checkProxy()) return;
    const gen = ++attemptGenRef.current;
    setBusy(true);
    setError(null);
    try {
      await sendCindyPhoneCode({
        providerName,
        realm,
        phone: phone.trim(),
        ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {})
      });
      if (attemptGenRef.current !== gen) return;
      setPhoneCodeSent(true);
      setPhoneCooldown(60);
    } catch (err) {
      if (attemptGenRef.current === gen) setError(errorText(err));
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleVerifyPhone = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !phone.trim() || !phoneCode.trim() || !checkProxy()) return;
    const gen = ++attemptGenRef.current;
    const targetSession = sessionId;
    setBusy(true);
    setError(null);
    try {
      const result = await verifyCindyPhoneCode({
        providerName,
        realm,
        phone: phone.trim(),
        code: phoneCode.trim(),
        ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {})
      });
      if (attemptGenRef.current !== gen) {
        if (result.status === "authenticated") await notifyAuthenticatedForSession(targetSession);
        return;
      }
      await applyLoginStatus(result, targetSession);
    } catch (err) {
      if (attemptGenRef.current === gen) setError(errorText(err));
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleStartBrowserLogin = async (params: {
    targetRealm: CindyAuthRealm;
    kind: "social" | "sso";
    providerOrConnectionId: string;
    label: string;
  }) => {
    if (busy || !checkProxy()) return;
    const gen = ++attemptGenRef.current;
    setBusy(true);
    setError(null);
    try {
      const res = await startCindyBrowserLogin({
        providerName,
        realm: params.targetRealm,
        kind: params.kind,
        providerOrConnectionId: params.providerOrConnectionId,
        openBrowser: true,
        ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {})
      });
      if (attemptGenRef.current !== gen) {
        void cancelCindyBrowserLogin(res.requestId).catch(() => {});
        return;
      }
      if (!res.opened && typeof window !== "undefined") {
        window.open(res.url, "_blank", "noopener,noreferrer");
      }
      pendingRequestIdRef.current = res.requestId;
      setStep({
        kind: "pending",
        requestId: res.requestId,
        url: res.url,
        label: params.label,
        cancelling: false,
        finishing: false
      });
    } catch (err) {
      if (attemptGenRef.current === gen) setError(errorText(err));
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleDiscoverSso = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !ssoOrgInput.trim() || !checkProxy()) return;
    const gen = ++attemptGenRef.current;
    setBusy(true);
    setError(null);
    try {
      const discovery = await discoverCindySso({
        providerName,
        org: ssoOrgInput.trim(),
        ...(proxyOverride !== undefined ? { proxy: proxyOverride } : {})
      });
      if (attemptGenRef.current !== gen) return;
      setSsoDiscovery(discovery);
    } catch (err) {
      if (attemptGenRef.current === gen) {
        setSsoDiscovery(null);
        setError(errorText(err));
      }
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleSelectAccount = async (accountId: string) => {
    if (step.kind !== "select_account" || busy) return;
    const gen = ++attemptGenRef.current;
    const targetSession = sessionId;
    setBusy(true);
    setError(null);
    try {
      const result = await selectCindyAccount({ sessionId: step.sessionId, accountId });
      if (attemptGenRef.current !== gen) {
        if (result.status === "authenticated") await notifyAuthenticatedForSession(targetSession);
        return;
      }
      await applyLoginStatus(result, targetSession);
    } catch (err) {
      if (attemptGenRef.current === gen) setError(errorText(err));
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleSsoSendCode = async () => {
    if (step.kind !== "sso_verification" || busy) return;
    const gen = ++attemptGenRef.current;
    setBusy(true);
    setError(null);
    try {
      await verifyCindySso({ sessionId: step.sessionId, action: "send" });
      if (attemptGenRef.current !== gen) return;
      setStep((prev) => (prev.kind === "sso_verification" ? { ...prev, codeSent: true } : prev));
    } catch (err) {
      if (attemptGenRef.current === gen) setError(errorText(err));
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleSsoVerify = async (event: FormEvent) => {
    event.preventDefault();
    if (step.kind !== "sso_verification" || busy || !ssoVerifyCode.trim()) return;
    const gen = ++attemptGenRef.current;
    const targetSession = sessionId;
    setBusy(true);
    setError(null);
    try {
      const result = await verifyCindySso({
        sessionId: step.sessionId,
        action: "verify",
        code: ssoVerifyCode.trim()
      });
      if (attemptGenRef.current !== gen) {
        if (result.status === "authenticated") await notifyAuthenticatedForSession(targetSession);
        return;
      }
      await applyLoginStatus(result, targetSession);
    } catch (err) {
      if (attemptGenRef.current === gen) setError(errorText(err));
    } finally {
      if (attemptGenRef.current === gen) setBusy(false);
    }
  };

  const handleCopyUrl = async (url: string) => {
    const ok = await copyTextToClipboard(url);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopiedUrl(ok);
    if (ok) copyTimerRef.current = setTimeout(() => setCopiedUrl(false), 1800);
  };

  const activeProviders = providersByRealm[realm] ?? DEFAULT_PROVIDERS_BY_REALM[realm];

  return (
    <Dialog
      open={open && !configured}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) void cancelPendingAndMaybeClose(true);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Sign in to Cindy</DialogTitle>
          <DialogDescription className="sr-only">
            Sign in to Cindy with a personal subscription or Enterprise SSO.
          </DialogDescription>
        </DialogHeader>

        {step.kind === "pending" ? (
          <div data-slot="cindy-pending-panel" className="flex flex-col gap-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary animate-live" />
                <span className="truncate">
                  {step.finishing ? "Finishing sign-in…" : `Waiting for ${step.label} sign-in…`}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void cancelPendingAndMaybeClose(false)}
                disabled={step.cancelling || step.finishing}
              >
                {step.cancelling ? "Cancelling…" : "Cancel"}
              </Button>
            </div>
            <div className="flex min-w-0 items-center gap-1.5 rounded-md border border-border-soft bg-panel py-1 pl-2.5 pr-1">
              <span
                data-slot="cindy-auth-url"
                title={step.url}
                className="min-w-0 flex-1 select-all truncate font-mono text-[11px] text-muted-foreground"
              >
                {step.url}
              </span>
              <Button type="button" variant="outline" size="xs" onClick={() => void handleCopyUrl(step.url)}>
                {copiedUrl ? <Check className="size-3" /> : <Copy className="size-3" />}
                <span>{copiedUrl ? "Copied" : "Copy"}</span>
              </Button>
              <Button variant="outline" size="xs" asChild>
                <a href={step.url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="size-3" />
                  <span>Open</span>
                </a>
              </Button>
            </div>
            <p className="text-2xs text-muted-foreground">
              Finish sign-in in the opened page.
            </p>
          </div>
        ) : step.kind === "select_account" ? (
          <div data-slot="cindy-select-account" className="flex flex-col gap-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Choose a Cindy account</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  setStep({ kind: "choose" });
                  setError(null);
                }}
                disabled={busy}
              >
                Back
              </Button>
            </div>
            <div className="flex flex-col gap-1.5">
              {step.accounts.map((account) => (
                <button
                  key={account.id}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSelectAccount(account.id)}
                  className="flex items-center justify-between gap-2 rounded-md border border-border-soft bg-panel px-3 py-2 text-left transition-colors hover:border-ring hover:bg-sel disabled:opacity-50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{account.displayName}</div>
                    <div className="truncate text-2xs text-muted-foreground">
                      {account.kind === "org" ? (account.orgName || "Organization") : "Personal"}
                      {account.email ? ` · ${account.email}` : ""}
                    </div>
                  </div>
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {account.kind === "org" ? "Org" : "Personal"}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : step.kind === "sso_verification" ? (
          <form data-slot="cindy-sso-verify" onSubmit={(event) => void handleSsoVerify(event)} className="flex flex-col gap-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <ShieldCheck className="size-3.5" />
                <span>Verify organization sign-in</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  setStep({ kind: "choose" });
                  setSsoVerifyCode("");
                  setError(null);
                }}
                disabled={busy}
              >
                Back
              </Button>
            </div>
            <p className="text-muted-foreground">
              {step.codeSent ? "Enter the verification code sent to " : "Send a verification code to "}
              <span className="font-mono text-foreground">{step.targetMasked}</span> ({step.channel.toUpperCase()}).
            </p>
            <div className="flex min-w-0 items-center gap-1.5">
              <input
                type="text"
                inputMode="numeric"
                aria-label="SSO verification code"
                value={ssoVerifyCode}
                onChange={(event) => setSsoVerifyCode(event.target.value)}
                placeholder="Verification code"
                disabled={busy}
                className={INPUT_CLASS}
                {...DISABLE_TEXT_ASSIST_PROPS}
              />
              <Button type="button" variant="outline" size="sm" onClick={() => void handleSsoSendCode()} disabled={busy}>
                {step.codeSent ? "Resend" : "Send code"}
              </Button>
              <Button type="submit" size="sm" disabled={busy || !ssoVerifyCode.trim()}>
                Verify
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-3 text-xs">
            <div className="inline-flex self-start rounded-md border border-border-soft bg-panel p-0.5" role="tablist" aria-label="Cindy sign-in mode">
              {(
                [
                  { id: "personal", label: "Personal" },
                  { id: "sso", label: "Enterprise SSO" }
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={modeTab === tab.id}
                  onClick={() => {
                    setModeTab(tab.id);
                    setError(null);
                  }}
                  className={cn(
                    "hit relative rounded px-2.5 py-1 text-xs font-medium transition-colors pointer-coarse:min-h-8",
                    modeTab === tab.id
                      ? "bg-sel text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {modeTab === "personal" ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">Region</span>
                  <div className="inline-flex rounded-md border border-border-soft bg-panel p-0.5" role="group" aria-label="Cindy region">
                    {(
                      [
                        { id: "cn", label: "China (cindy.com.cn)" },
                        { id: "global", label: "Global (cindy.app)" }
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={realm === item.id}
                        onClick={() => {
                          setRealm(item.id);
                          setError(null);
                        }}
                        className={cn(
                          "rounded px-2 py-1 text-2xs font-medium transition-colors pointer-coarse:min-h-8",
                          realm === item.id
                            ? "bg-sel text-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {activeProviders.phone ? (
                  <form onSubmit={(event) => void handleVerifyPhone(event)} className="flex flex-col gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Smartphone className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <input
                        type="tel"
                        aria-label="Phone number"
                        value={phone}
                        onChange={(event) => setPhone(event.target.value)}
                        placeholder="Phone number (e.g. 13800138000)"
                        disabled={busy}
                        className={INPUT_CLASS}
                        {...DISABLE_TEXT_ASSIST_PROPS}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleSendPhoneCode()}
                        disabled={busy || !phone.trim() || phoneCooldown > 0}
                        className="shrink-0"
                      >
                        {phoneCooldown > 0 ? `Resend (${phoneCooldown}s)` : phoneCodeSent ? "Resend code" : "Send code"}
                      </Button>
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 pl-5">
                      <input
                        type="text"
                        inputMode="numeric"
                        aria-label="SMS verification code"
                        value={phoneCode}
                        onChange={(event) => setPhoneCode(event.target.value)}
                        placeholder="SMS verification code"
                        disabled={busy}
                        className={INPUT_CLASS}
                        {...DISABLE_TEXT_ASSIST_PROPS}
                      />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={busy || !phone.trim() || !phoneCode.trim()}
                        className="shrink-0"
                      >
                        <LogIn className="size-3.5" />
                        <span>{busy ? "Signing in…" : "Sign in"}</span>
                      </Button>
                    </div>
                  </form>
                ) : null}

                {activeProviders.social.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    {activeProviders.phone ? (
                      <div className="text-2xs text-muted-foreground">Or continue with</div>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      {activeProviders.social.map((provider) => (
                        <Button
                          key={provider}
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void handleStartBrowserLogin({
                              targetRealm: realm,
                              kind: "social",
                              providerOrConnectionId: provider,
                              label: SOCIAL_LABELS[provider]
                            })
                          }
                        >
                          <LogIn className="size-3.5" />
                          <span>Continue with {SOCIAL_LABELS[provider]}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                <form onSubmit={(event) => void handleDiscoverSso(event)} className="flex min-w-0 items-center gap-1.5">
                  <input
                    type="text"
                    aria-label="Organization domain or email"
                    value={ssoOrgInput}
                    onChange={(event) => setSsoOrgInput(event.target.value)}
                    placeholder="Organization slug, domain, or work email"
                    disabled={busy}
                    className={INPUT_CLASS}
                    {...DISABLE_TEXT_ASSIST_PROPS}
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    size="sm"
                    disabled={busy || !ssoOrgInput.trim()}
                    className="shrink-0"
                  >
                    <Search className="size-3.5" />
                    <span>{busy ? "Finding…" : "Find organization"}</span>
                  </Button>
                </form>

                {ssoDiscovery ? (
                  <div
                    data-slot="cindy-sso-connections"
                    className="flex flex-col gap-2 rounded-md border border-border-soft bg-panel p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">{ssoDiscovery.orgName}</span>
                      <span className="rounded-full border border-border-soft bg-background px-2 py-0.5 text-2xs text-muted-foreground">
                        {REALM_LABELS[ssoDiscovery.region]}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {ssoDiscovery.connections.map((conn) => (
                        <Button
                          key={conn.connectionId}
                          type="button"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void handleStartBrowserLogin({
                              targetRealm: ssoDiscovery.region,
                              kind: "sso",
                              providerOrConnectionId: conn.connectionId,
                              label: conn.connectionName
                            })
                          }
                        >
                          <LogIn className="size-3.5" />
                          <span>Continue with {conn.connectionName}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        )}

        {error ? (
          <p data-slot="cindy-auth-error" role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function CindyAuthBox({
  providerName,
  auth,
  busy = false,
  canAuth,
  proxyOverride,
  proxyError,
  thresholdPercent,
  pollIntervalMs,
  saveFirstText = "Save provider first",
  onPrepareAuth,
  onAuthenticated,
  onSignedOut
}: {
  providerName: string;
  auth?: CindyAuthSettings;
  busy?: boolean;
  canAuth: boolean;
  proxyOverride?: string;
  proxyError?: string;
  thresholdPercent?: number | null;
  pollIntervalMs?: number;
  saveFirstText?: string;
  onPrepareAuth?: () => Promise<string | null>;
  onAuthenticated: () => Promise<void> | void;
  onSignedOut: () => Promise<void> | void;
}) {
  const configured = Boolean(auth?.configured);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogSession, setDialogSession] = useState(0);
  const [preparing, setPreparing] = useState(false);
  const [preparedProviderName, setPreparedProviderName] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveProviderName = providerName || preparedProviderName;
  const balanceKey = configured && effectiveProviderName
    ? `${effectiveProviderName}:${auth?.realm ?? ""}:${auth?.kind ?? ""}:${auth?.displayName ?? ""}`
    : "";
  const [balanceState, setBalanceState] = useState<BalanceState>({
    key: "",
    balance: null,
    error: null,
    refreshing: false
  });
  const balanceSeqRef = useRef(0);

  const refreshBalance = useCallback((key: string, targetProvider: string) => {
    const seq = ++balanceSeqRef.current;
    setBalanceState((prev) => ({ ...prev, key, refreshing: true }));
    void fetchCindyBalance(targetProvider).then(
      (balance) => {
        if (balanceSeqRef.current !== seq) return;
        setBalanceState({ key, balance, error: null, refreshing: false });
      },
      (err) => {
        if (balanceSeqRef.current !== seq) return;
        setBalanceState({ key, balance: null, error: errorText(err), refreshing: false });
      }
    );
  }, []);

  useEffect(() => {
    if (!configured || !effectiveProviderName || !balanceKey) return;
    const seq = ++balanceSeqRef.current;
    let active = true;
    void fetchCindyBalance(effectiveProviderName).then(
      (balance) => {
        if (!active || balanceSeqRef.current !== seq) return;
        setBalanceState({ key: balanceKey, balance, error: null, refreshing: false });
      },
      (err) => {
        if (!active || balanceSeqRef.current !== seq) return;
        setBalanceState({ key: balanceKey, balance: null, error: errorText(err), refreshing: false });
      }
    );
    return () => {
      active = false;
    };
  }, [configured, effectiveProviderName, balanceKey]);

  const handleOpenSignIn = async () => {
    if (!canAuth || busy || preparing) return;
    if (!effectiveProviderName) {
      if (!onPrepareAuth) return;
      setPreparing(true);
      setError(null);
      try {
        const savedId = await onPrepareAuth();
        if (!mountedRef.current || !savedId) return;
        setPreparedProviderName(savedId);
        setDialogSession((prev) => prev + 1);
        setDialogOpen(true);
      } catch (err) {
        if (mountedRef.current) setError(errorText(err));
      } finally {
        if (mountedRef.current) setPreparing(false);
      }
      return;
    }
    setDialogSession((prev) => prev + 1);
    setDialogOpen(true);
  };

  const handleSignOut = async () => {
    if (signingOut || busy || !effectiveProviderName) return;
    setSigningOut(true);
    setError(null);
    try {
      await logoutCindy(effectiveProviderName);
      await onSignedOut();
    } catch (err) {
      if (mountedRef.current) setError(errorText(err));
    } finally {
      if (mountedRef.current) setSigningOut(false);
    }
  };

  const dialog = canAuth && effectiveProviderName ? (
    <CindySignInDialog
      open={dialogOpen}
      sessionId={dialogSession}
      configured={configured}
      providerName={effectiveProviderName}
      initialRealm={auth?.realm ?? "cn"}
      proxyOverride={proxyOverride}
      proxyError={proxyError}
      pollIntervalMs={pollIntervalMs}
      onClose={() => setDialogOpen(false)}
      onAuthenticated={onAuthenticated}
    />
  ) : null;

  const primaryLabel = auth?.displayName || auth?.email || "Signed in";
  const kindBadge = auth?.kind === "org"
    ? (auth.orgName ? `Organization · ${auth.orgName}` : "Organization")
    : (auth?.accountTier ? `Personal · ${auth.accountTier}` : "Personal");
  const realmBadge = auth?.realm ? REALM_LABELS[auth.realm] : "";

  // Keep CindySignInDialog at a stable sibling slot across signed-out -> signed-in
  // transitions so a settings SSE refresh never unmounts it mid-completion.
  return (
    <>
      {configured && auth ? (
        <div data-slot="cindy-auth-signed-in" className="flex w-full min-w-0 max-w-full flex-col gap-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-sm font-medium text-foreground">{primaryLabel}</span>
                <span className="inline-flex items-center gap-1 rounded-full border border-border-soft bg-panel px-2 py-0.5 text-2xs text-muted-foreground">
                  {auth.kind === "org" ? <Building2 className="size-3" /> : <User className="size-3" />}
                  <span>{kindBadge}</span>
                </span>
                {realmBadge ? (
                  <span className="rounded-full border border-border-soft bg-panel px-2 py-0.5 text-2xs text-muted-foreground">
                    {realmBadge}
                  </span>
                ) : null}
              </div>
              {auth.email && auth.email !== primaryLabel ? (
                <div className="truncate text-xs text-muted-foreground">{auth.email}</div>
              ) : null}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleSignOut()}
              disabled={signingOut || busy}
            >
              <LogOut className="size-3.5" />
              <span>{signingOut ? "Signing out…" : "Sign out"}</span>
            </Button>
          </div>

          <CindyBalanceCard
            providerName={effectiveProviderName}
            balanceKey={balanceKey}
            state={balanceState}
            thresholdPercent={thresholdPercent}
            onRefresh={() => refreshBalance(balanceKey, effectiveProviderName)}
          />

          {error ? (
            <p role="alert" className="text-xs text-destructive">{error}</p>
          ) : null}
        </div>
      ) : (
        <div data-slot="cindy-auth-signed-out" className="flex w-full min-w-0 max-w-full flex-col gap-2">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-muted-foreground">
                {auth?.status === "reauth" ? "Sign in again" : "Not signed in"}
              </div>
              {!canAuth && saveFirstText ? (
                <div className="text-xs text-muted-foreground">{saveFirstText}</div>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              disabled={!canAuth || busy || preparing}
              onClick={() => void handleOpenSignIn()}
            >
              <LogIn className="size-3.5" />
              <span>{preparing ? "Saving…" : "Sign in to Cindy"}</span>
            </Button>
          </div>
          {error ? (
            <p role="alert" className="text-xs text-destructive">{error}</p>
          ) : null}
        </div>
      )}
      {dialog}
    </>
  );
}
