import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api-paths";
import { readJson, saveSettingsConfig } from "./settings-api";
import { SettingsConfigContext, type SettingsConfigStore } from "./settings-config";
import { onSettingsSaveLanded, queueSettingsSave, settingsSavesSettled, takeUnclaimedRestartReasons, useSettingsSaving } from "./settings-save-queue";
import type { SettingsConfigPayload, SettingsConfigResponse, SettingsConfigUpdate } from "@shared/settings";
import { errorText } from "@shared/error-text";

export function SettingsConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<SettingsConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [restartReasons, setRestartReasons] = useState<string[]>([]);
  // Saves asked for and not yet answered, any section's and any visit's.
  const saving = useSettingsSaving();
  // Monotonic save counter guarding reload against response reordering: a GET
  // requested before a save's POST can resolve after it, carrying a pre-save
  // snapshot. Applying that snapshot would regress config — ProvidersPane's
  // reconcile would then drop a just-saved new/renamed card, and the next
  // whole-set save would silently delete that provider server-side. A save
  // landing bumps the epoch when it applies its response; a reload applies its
  // response only if the epoch is unchanged since its fetch started, and
  // otherwise refetches once.
  const saveEpochRef = useRef(0);
  // Monotonic refresh sequence preventing out-of-order background GETs (e.g.
  // successive `mandate:settings-changed` SSE events) from overwriting newer state.
  const loadSeqRef = useRef(0);

  // Every save as it lands, this visit's or one an earlier visit left on its
  // way: its answer is the config after it. Subscribed before the first read.
  useEffect(() => {
    const addReason = (reason: string) => setRestartReasons((prev) => (prev.includes(reason) ? prev : [...prev, reason]));
    for (const reason of takeUnclaimedRestartReasons()) addReason(reason);
    return onSettingsSaveLanded((payload, restartReason) => {
      saveEpochRef.current += 1;
      setConfig(payload);
      if (payload.restartRequired && restartReason) addReason(restartReason);
    });
  }, []);

  const loadConfigSnapshot = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current;
    if (!silent) setLoading(true);
    try {
      // A save still on its way (an earlier visit's included) lands first: a
      // read before it would show the config from before it.
      await settingsSavesSettled();
      for (let attempt = 0; attempt < 2; attempt++) {
        if (loadSeqRef.current !== seq) return;
        const epoch = saveEpochRef.current;
        const res = await fetch(api.settingsConfig);
        const payload = await readJson<SettingsConfigResponse>(res);
        if (loadSeqRef.current !== seq) return;
        if (saveEpochRef.current !== epoch) continue; // stale — a save applied mid-flight
        setConfig(payload);
        setLoadError("");
        return;
      }
      // Both attempts raced a save; its response is the fresher config anyway.
    } catch (err) {
      if (!silent && loadSeqRef.current === seq) setLoadError(errorText(err));
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, []);

  const reload = useCallback(() => loadConfigSnapshot(false), [loadConfigSnapshot]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const onSettingsChanged = () => { void loadConfigSnapshot(true); };
    window.addEventListener("mandate:settings-changed", onSettingsChanged);
    return () => window.removeEventListener("mandate:settings-changed", onSettingsChanged);
  }, [loadConfigSnapshot]);

  // Saves go out one at a time, in the order they were asked for, whatever
  // visit asked (settings-save-queue): a section mounted again, or Settings
  // left and opened again, queues behind what is still on its way. Errors
  // from the save propagate to the caller — units render them.
  const savePatch = useCallback(
    (patch: SettingsConfigUpdate, restartReason?: string) => queueSettingsSave(() => saveSettingsConfig(patch), restartReason),
    []
  );

  const mutateConfig = useCallback(
    async <T extends { config: SettingsConfigPayload }>(
      send: () => Promise<T>,
      restartReason?: string
    ): Promise<T> => {
      let result!: T;
      await queueSettingsSave(async () => {
        result = await send();
        return { ok: true, ...result.config };
      }, restartReason);
      return result;
    },
    []
  );

  const clearRestartReasons = useCallback(() => setRestartReasons([]), []);

  const value = useMemo<SettingsConfigStore>(
    () => ({ config, loading, loadError, reload, savePatch, mutateConfig, saving, restartReasons, clearRestartReasons }),
    [config, loading, loadError, reload, savePatch, mutateConfig, saving, restartReasons, clearRestartReasons]
  );

  return <SettingsConfigContext.Provider value={value}>{children}</SettingsConfigContext.Provider>;
}
