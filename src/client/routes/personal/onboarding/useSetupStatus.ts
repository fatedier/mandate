import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/lib/api-paths";
import { readJson } from "@/routes/settings/settings-api";
import {
  readSetupSessionActive,
  shouldResumePartialSetup,
  writeSetupSessionActive
} from "@/routes/projects/setup/session-storage";
import type { SetupStatusResponse } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";

function isSetupStatusResponse(value: unknown): value is SetupStatusResponse {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Boolean(
    record.models && typeof record.models === "object"
    && record.terminal && typeof record.terminal === "object"
    && record.projects && typeof record.projects === "object"
  );
}

/** Loads `/api/setup/status` for the Personal agent page and tracks whether
 *  the current browser session is walking through first-run setup. */
export function useSetupStatus(agentNamed: boolean) {
  const [status, setStatus] = useState<SetupStatusResponse | null>(null);
  const [resolved, setResolved] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [firstRunSession, setFirstRunSession] = useState(readSetupSessionActive);
  const readSeq = useRef(0);
  const agentNamedRef = useRef(agentNamed);
  useLayoutEffect(() => {
    agentNamedRef.current = agentNamed;
  }, [agentNamed]);

  const applyLoaded = useCallback((raw: unknown): SetupStatusResponse | null => {
    if (!isSetupStatusResponse(raw)) {
      setError(null);
      return null;
    }
    setError(null);
    setStatus(raw);
    const needsResume = raw.firstRun || shouldResumePartialSetup(raw, raw.projects.count > 0);
    if (needsResume) {
      setFirstRunSession(true);
      writeSetupSessionActive(true);
    } else if (raw.models.ready && agentNamedRef.current) {
      setFirstRunSession(false);
      writeSetupSessionActive(false);
    }
    return raw;
  }, []);

  // Derive completion when `agentNamed` hydrates over SSE without re-fetching
  // `/api/setup/status` a second time on cold load or calling setState in an effect.
  const setupCompleted = Boolean(
    status
    && agentNamed
    && status.models.ready
    && !(status.firstRun || shouldResumePartialSetup(status, status.projects.count > 0))
  );
  const effectiveFirstRunSession = setupCompleted ? false : firstRunSession;

  useEffect(() => {
    if (setupCompleted) writeSetupSessionActive(false);
  }, [setupCompleted]);

  const reload = useCallback(async (): Promise<SetupStatusResponse | null> => {
    const seq = ++readSeq.current;
    setLoading(true);
    try {
      const res = await fetch(api.setupStatus);
      const raw = await readJson<unknown>(res);
      if (seq !== readSeq.current) return null;
      return applyLoaded(raw);
    } catch (err) {
      if (seq === readSeq.current) setError(errorText(err));
      return null;
    } finally {
      if (seq === readSeq.current) {
        setLoading(false);
        setResolved(true);
      }
    }
  }, [applyLoaded]);

  useEffect(() => {
    const seq = ++readSeq.current;
    void fetch(api.setupStatus)
      .then((res) => readJson<unknown>(res))
      .then(
        (raw) => { if (seq === readSeq.current) applyLoaded(raw); },
        (err: unknown) => { if (seq === readSeq.current) setError(errorText(err)); }
      )
      .finally(() => {
        if (seq === readSeq.current) {
          setLoading(false);
          setResolved(true);
        }
      });
  }, [applyLoaded]);

  useEffect(() => {
    const onSettingsChanged = () => {
      void reload();
    };
    window.addEventListener("mandate:settings-changed", onSettingsChanged);
    return () => window.removeEventListener("mandate:settings-changed", onSettingsChanged);
  }, [reload]);

  return {
    status,
    resolved,
    loading,
    error,
    firstRunSession: effectiveFirstRunSession,
    setFirstRunSession,
    reload
  };
}
