import { api } from "./api-paths";
import { isTauriRuntime, mandateDesktopConfig } from "./runtime";
import { errorText } from "@shared/error-text";

type RestartResult = "restarted" | "unavailable";

const DESKTOP_API_BASE_OVERRIDE_KEY = "mandate.desktop.apiBaseUrl";
const DESKTOP_WINDOW_NAME_PREFIX = "__mandate_api__:";

function persistDesktopApiBaseOverride(nextBase: string): boolean {
  let savedInWindowName = false;
  try {
    const marker = `${DESKTOP_WINDOW_NAME_PREFIX}${nextBase}`;
    window.name = marker;
    savedInWindowName = window.name === marker;
  } catch {
    // Fall back to sessionStorage below.
  }
  let savedInSessionStorage = false;
  try {
    window.sessionStorage.setItem(DESKTOP_API_BASE_OVERRIDE_KEY, nextBase);
    savedInSessionStorage = window.sessionStorage.getItem(DESKTOP_API_BASE_OVERRIDE_KEY) === nextBase;
  } catch {
    // Clear any stale override from an earlier restart so it cannot shadow window.name.
    try {
      window.sessionStorage.removeItem(DESKTOP_API_BASE_OVERRIDE_KEY);
    } catch {
      // Ignore storage errors; window.name takes precedence on reload.
    }
  }
  return savedInWindowName || savedInSessionStorage;
}

export function syncDesktopApiBaseUrl(nextBase: string | null | undefined): boolean {
  if (!isTauriRuntime() || typeof nextBase !== "string" || !nextBase.trim()) return false;
  const currentBase = mandateDesktopConfig()?.apiBaseUrl ?? "";
  if (nextBase === currentBase) return false;
  if (!persistDesktopApiBaseOverride(nextBase)) {
    throw new Error("Backend restarted on a new port, but the window could not persist the new address. Quit and reopen Mandate.");
  }
  window.location.reload();
  return true;
}

export async function restartBackendIfAvailable(): Promise<RestartResult> {
  if (!isTauriRuntime()) return "unavailable";

  const { invoke } = await import("@tauri-apps/api/core");
  const nextBase = await invoke<string | undefined>("restart_backend");
  if (syncDesktopApiBaseUrl(nextBase)) {
    return "restarted";
  }
  await waitForBackend();
  return "restarted";
}

async function waitForBackend() {
  const deadline = Date.now() + 15000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(api.info, {
        method: "HEAD", cache: "no-store",
        signal: AbortSignal.timeout(Math.min(3000, Math.max(1, deadline - Date.now())))
      });
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const message = errorText(lastError ?? "timeout");
  throw new Error(`backend did not become ready after restart (${message})`);
}
