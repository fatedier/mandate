import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "@shared/error-text";
import type { SettingsConfigResponse } from "@shared/settings";
import {
  cancelCodexLogin,
  completeCodexLogin,
  pollCodexLogin,
  startCodexLoginSession
} from "./settings-api";

export type CodexAuthStatus = NonNullable<SettingsConfigResponse["models"]["providers"][string]["auth"]>;

export type CodexLoginMode = "browser" | "link";

export interface CodexLoginSession {
  /** Caller-defined owner key (e.g. provider card ID in Settings or provider name in onboarding). */
  ownerKey: string;
  providerName: string;
  requestId: string;
  url: string;
  mode: CodexLoginMode;
  opened: boolean;
  submittingCallback: boolean;
  cancelling: boolean;
  /** True when cancellation was refused because a callback exchange is already in flight. */
  finishing: boolean;
  callbackError: string | null;
}

export interface CodexLoginAccountInfo {
  email?: string;
  accountId?: string;
}

export interface UseCodexLoginFlowResult {
  session: CodexLoginSession | null;
  startingOwnerKey: string | null;
  start: (params: {
    ownerKey: string;
    providerName: string;
    mode: CodexLoginMode;
    proxy?: string;
    onStarted?: (info: { mode: CodexLoginMode; opened: boolean }) => void;
    onAuthenticated: (
      providerName: string,
      models: string[],
      account?: CodexLoginAccountInfo
    ) => Promise<void> | void;
    onFailed: (error: string) => void;
    onCancelled?: () => void;
  }) => Promise<void>;
  submitCallback: (callbackUrl: string) => Promise<void>;
  cancel: () => Promise<void>;
}

interface ActiveLoginEntry {
  runId: number;
  requestId: string;
  providerName: string;
  controller: AbortController;
  /** True once this attempt has been replaced or dismissed from UI ownership. */
  retired: boolean;
  /** True once this attempt reached a terminal state (authenticated, failed, or confirmed cancelled). */
  settled: boolean;
  pollingStarted: boolean;
  submittingCallback: boolean;
  cancelling: boolean;
  onAuthenticated: (
    providerName: string,
    models: string[],
    account?: CodexLoginAccountInfo
  ) => Promise<void> | void;
  onFailed: (error: string) => void;
  onCancelled?: () => void;
}

const CANCELLED_LOGIN_ERROR = "ChatGPT sign-in was cancelled.";

function isCancelledStatus(status: { status: string; error?: string; cancelled?: boolean }): boolean {
  return status.status === "failed" && (status.cancelled === true || status.error === CANCELLED_LOGIN_ERROR);
}

/** Coordinates an interactive ChatGPT OAuth session: browser open or link-only
 *  start, background status polling, manual callback URL completion, and
 *  server-confirmed cancellation (preserving completion when a callback
 *  exchange is already in flight). */
export function useCodexLoginFlow(): UseCodexLoginFlowResult {
  const [session, setSession] = useState<CodexLoginSession | null>(null);
  const [startingOwnerKey, setStartingOwnerKey] = useState<string | null>(null);

  const activeRef = useRef<ActiveLoginEntry | null>(null);
  const nextRunIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dismissEntryCancelled = useCallback((entry: ActiveLoginEntry) => {
    if (entry.settled) return;
    const isCurrent = activeRef.current === entry;
    entry.retired = true;
    entry.settled = true;
    entry.controller.abort();
    if (isCurrent) {
      activeRef.current = null;
      if (mountedRef.current) {
        setStartingOwnerKey(null);
        setSession(null);
        entry.onCancelled?.();
      }
    }
  }, []);

  const finishEntry = useCallback(async (
    entry: ActiveLoginEntry,
    outcome:
      | { kind: "authenticated"; models: string[]; account?: CodexLoginAccountInfo }
      | { kind: "failed"; error: string }
  ) => {
    if (entry.settled) return;
    const isCurrent = activeRef.current === entry;
    entry.retired = true;
    entry.settled = true;
    entry.controller.abort();
    if (isCurrent) {
      activeRef.current = null;
      if (mountedRef.current) {
        setStartingOwnerKey(null);
        setSession(null);
      }
    }
    if (outcome.kind === "authenticated") {
      try {
        await entry.onAuthenticated(entry.providerName, outcome.models, outcome.account);
      } catch (err) {
        if (isCurrent && mountedRef.current) entry.onFailed(errorText(err));
      }
    } else if (isCurrent && mountedRef.current) {
      entry.onFailed(outcome.error);
    }
  }, []);

  const startPolling = useCallback((entry: ActiveLoginEntry) => {
    if (entry.pollingStarted || entry.settled || !entry.requestId) return;
    entry.pollingStarted = true;
    void pollCodexLogin(entry.requestId, entry.controller.signal).then(
      (status) => {
        if (!status) return;
        if (status.status === "authenticated") {
          void finishEntry(entry, {
            kind: "authenticated",
            models: status.models ?? [],
            account: { email: status.email, accountId: status.accountId }
          });
        } else if (isCancelledStatus(status)) {
          dismissEntryCancelled(entry);
        } else if (status.status === "failed") {
          void finishEntry(entry, { kind: "failed", error: status.error || "ChatGPT sign-in failed." });
        }
      },
      (err) => {
        entry.pollingStarted = false;
        if (entry.controller.signal.aborted || entry.settled) return;
        // Let an in-flight manual completion or cancel request stay authoritative
        // instead of discarding its outcome on a concurrent poll transport error.
        if (entry.submittingCallback || entry.cancelling) return;
        void finishEntry(entry, { kind: "failed", error: errorText(err) });
      }
    );
  }, [dismissEntryCancelled, finishEntry]);

  /** Confirms server cancellation for a retired session before abandoning it:
   *  if authentication already finished or is actively exchanging on the server,
   *  deliver `onAuthenticated` (immediately or via headless polling). */
  const retireWithServerCancel = useCallback((entry: ActiveLoginEntry) => {
    if (entry.settled || entry.cancelling || !entry.requestId) return;
    entry.cancelling = true;
    void cancelCodexLogin(entry.requestId).then(
      (result) => {
        entry.cancelling = false;
        if (entry.settled) return;
        if (result.cancelled || result.notFound || (result.status && isCancelledStatus(result.status))) {
          entry.settled = true;
          entry.controller.abort();
          return;
        }
        if (result.status?.status === "authenticated") {
          void finishEntry(entry, {
            kind: "authenticated",
            models: result.status.models ?? [],
            account: { email: result.status.email, accountId: result.status.accountId }
          });
          return;
        }
        if (result.status?.status === "failed") {
          entry.settled = true;
          entry.controller.abort();
          return;
        }
        // Cancellation was refused while still pending (callback exchange in
        // flight): ensure headless polling runs so `onAuthenticated` still fires.
        startPolling(entry);
      },
      () => {
        entry.cancelling = false;
        if (entry.settled) return;
        // Network error cancelling retired attempt: observe completion headlessly.
        startPolling(entry);
      }
    );
  }, [finishEntry, startPolling]);

  const retirePrevious = useCallback((prev: ActiveLoginEntry) => {
    if (prev.settled) return;
    prev.retired = true;
    if (prev.requestId) {
      retireWithServerCancel(prev);
    }
    // If `/start` has not returned yet, leave `prev` unsettled; `start()` will
    // observe `prev.retired` once `login.requestId` arrives and run
    // `retireWithServerCancel(prev)` with the real request ID.
  }, [retireWithServerCancel]);

  const start = useCallback<UseCodexLoginFlowResult["start"]>(async ({
    ownerKey,
    providerName,
    mode,
    proxy,
    onStarted,
    onAuthenticated,
    onFailed,
    onCancelled
  }) => {
    const previous = activeRef.current;
    const runId = ++nextRunIdRef.current;
    const controller = new AbortController();
    const entry: ActiveLoginEntry = {
      runId,
      requestId: "",
      providerName,
      controller,
      retired: false,
      settled: false,
      pollingStarted: false,
      submittingCallback: false,
      cancelling: false,
      onAuthenticated,
      onFailed,
      ...(onCancelled ? { onCancelled } : {})
    };
    activeRef.current = entry;
    if (previous) retirePrevious(previous);

    setSession(null);
    setStartingOwnerKey(ownerKey);

    try {
      const login = await startCodexLoginSession(providerName, {
        openBrowser: mode === "browser",
        ...(proxy !== undefined ? { proxy } : {})
      });
      entry.requestId = login.requestId;
      if (activeRef.current !== entry || entry.retired || entry.settled) {
        entry.retired = true;
        retireWithServerCancel(entry);
        return;
      }
      if (mountedRef.current) {
        setStartingOwnerKey(null);
      }
      if (mode === "browser" && !login.opened && typeof window !== "undefined") {
        window.open(login.url, "_blank", "noopener,noreferrer");
      }
      if (mountedRef.current) {
        setSession({
          ownerKey,
          providerName,
          requestId: login.requestId,
          url: login.url,
          mode,
          opened: login.opened,
          submittingCallback: false,
          cancelling: false,
          finishing: false,
          callbackError: null
        });
        onStarted?.({ mode, opened: login.opened });
      }

      startPolling(entry);
    } catch (err) {
      entry.retired = true;
      entry.settled = true;
      if (activeRef.current !== entry) return;
      activeRef.current = null;
      if (mountedRef.current) {
        setStartingOwnerKey(null);
        setSession(null);
        onFailed(errorText(err));
      }
    }
  }, [retirePrevious, retireWithServerCancel, startPolling]);

  const submitCallback = useCallback(async (callbackUrl: string) => {
    const entry = activeRef.current;
    const trimmed = callbackUrl.trim();
    if (!entry || entry.settled || entry.cancelling || entry.submittingCallback || !entry.requestId || !trimmed) return;
    const { requestId } = entry;
    entry.submittingCallback = true;
    setSession((current) =>
      current && current.requestId === requestId
        ? { ...current, submittingCallback: true, callbackError: null }
        : current
    );
    try {
      const result = await completeCodexLogin(requestId, trimmed);
      entry.submittingCallback = false;
      if (entry.settled) return;
      if (result.status === "authenticated") {
        await finishEntry(entry, {
          kind: "authenticated",
          models: result.models ?? [],
          account: { email: result.email, accountId: result.accountId }
        });
      } else if (isCancelledStatus(result)) {
        dismissEntryCancelled(entry);
      } else if (result.status === "failed") {
        await finishEntry(entry, { kind: "failed", error: result.error || "ChatGPT sign-in failed." });
      } else {
        if (mountedRef.current && activeRef.current === entry) {
          setSession((current) =>
            current && current.requestId === requestId ? { ...current, submittingCallback: false } : current
          );
        }
        startPolling(entry);
      }
    } catch (err) {
      entry.submittingCallback = false;
      if (entry.settled) return;
      if (mountedRef.current && activeRef.current === entry) {
        setSession((current) =>
          current && current.requestId === requestId
            ? { ...current, submittingCallback: false, callbackError: errorText(err) }
            : current
        );
      }
      startPolling(entry);
    }
  }, [dismissEntryCancelled, finishEntry, startPolling]);

  const cancel = useCallback(async () => {
    const entry = activeRef.current;
    if (!entry || entry.settled || entry.cancelling) return;
    const { requestId } = entry;
    if (!requestId) {
      // `/start` has not returned yet: dismiss UI ownership immediately, but
      // keep `entry` unsettled so `start()` confirms server cancellation (or
      // delivers completion if the server refused cancel) once `requestId` arrives.
      entry.retired = true;
      activeRef.current = null;
      if (mountedRef.current) {
        setStartingOwnerKey(null);
        setSession(null);
        entry.onCancelled?.();
      }
      return;
    }
    entry.cancelling = true;
    if (mountedRef.current) {
      setSession((current) =>
        current && current.requestId === requestId ? { ...current, cancelling: true } : current
      );
    }
    try {
      const result = await cancelCodexLogin(requestId);
      if (entry.settled) return;
      if (result.cancelled || result.notFound) {
        dismissEntryCancelled(entry);
        return;
      }
      if (result.status?.status === "authenticated") {
        await finishEntry(entry, {
          kind: "authenticated",
          models: result.status.models ?? [],
          account: { email: result.status.email, accountId: result.status.accountId }
        });
        return;
      }
      if (result.status?.status === "failed") {
        if (isCancelledStatus(result.status)) {
          dismissEntryCancelled(entry);
        } else {
          await finishEntry(entry, { kind: "failed", error: result.status.error || "ChatGPT sign-in failed." });
        }
        return;
      }
      // Server refused cancellation (e.g. automatic callback is already
      // exchanging its code): keep the session open and let polling finish it.
      entry.cancelling = false;
      if (mountedRef.current && activeRef.current === entry) {
        setSession((current) =>
          current && current.requestId === requestId
            ? { ...current, cancelling: false, finishing: true }
            : current
        );
      }
      startPolling(entry);
    } catch {
      if (entry.settled) return;
      entry.cancelling = false;
      if (mountedRef.current && activeRef.current === entry) {
        setSession((current) =>
          current && current.requestId === requestId ? { ...current, cancelling: false } : current
        );
      }
      startPolling(entry);
    }
  }, [dismissEntryCancelled, finishEntry, startPolling]);

  return { session, startingOwnerKey, start, submitCallback, cancel };
}
