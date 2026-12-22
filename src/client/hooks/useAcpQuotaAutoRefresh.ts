import { useEffect } from "react";
import { usePageVisible } from "@/hooks/usePageVisible";
import { ACP_QUOTA_FOREGROUND_CHECK_INTERVAL_MS, useAcpQuotaStore } from "@/store/acp-quotas";

/** Silently refreshes stale (>1h), past-reset, or unfetched subscription quotas
 *  while the app is in foreground use. Pauses completely when the tab/window is
 *  hidden so background tabs never poll upstream CLIs or APIs. */
export function useAcpQuotaAutoRefresh(): void {
  const visible = usePageVisible();

  useEffect(() => {
    if (!visible) return;
    const check = () => {
      void useAcpQuotaStore.getState().refreshStale({ silent: true });
    };
    check();
    const timer = window.setInterval(check, ACP_QUOTA_FOREGROUND_CHECK_INTERVAL_MS);
    window.addEventListener("focus", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [visible]);
}
