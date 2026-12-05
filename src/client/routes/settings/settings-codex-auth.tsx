import { ExternalLink, LogIn, LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { SettingsConfigResponse } from "@shared/settings";

export type CodexAuthStatus = NonNullable<SettingsConfigResponse["models"]["providers"][string]["auth"]>;

/** Where a ChatGPT plan's usage and limits are seen and managed. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

/** Why a ChatGPT plan cannot be used until it is signed in again. */
export const CHATGPT_NO_PLAN_TEXT = "This sign-in did not allow ChatGPT plan usage. Sign in again and allow it.";

export function CodexAuthBox({
  auth,
  busy,
  canAuth,
  saveFirstText = "Save provider first",
  onLogin,
  onLogout
}: {
  auth?: CodexAuthStatus;
  busy: boolean;
  canAuth: boolean;
  saveFirstText?: string;
  onLogin: () => void;
  onLogout: () => void;
}) {
  const configured = Boolean(auth?.configured);
  const statusText = configured ? auth?.email || auth?.accountId || "Signed in" : "Not signed in";
  const detail = configured
    ? "Authenticated"
    : auth?.status === "reauth"
      ? "Sign in again"
      : auth?.status === "noPlan"
        ? CHATGPT_NO_PLAN_TEXT
        : canAuth
          ? "Signs in through your browser."
          : saveFirstText;

  return (
    // A line in its setting row, not a box of its own inside it.
    <div className="flex min-w-0 items-center justify-between gap-3">
      <div className="min-w-0">
        <div
          className={cn(
            "truncate text-sm font-medium",
            configured ? "text-foreground" : "text-muted-foreground"
          )}
        >
          {statusText}
        </div>
        {/* The plan's refusal is a sentence to read whole, not a label to cut. */}
        <div className={cn("text-xs text-muted-foreground", auth?.status === "noPlan" && !configured ? "" : "truncate")}>
          {detail}
        </div>
      </div>
      {configured ? (
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" asChild>
            <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
              <ExternalLink className="h-3.5 w-3.5" />
              <span>Manage usage</span>
            </a>
          </Button>
          <Button variant="outline" size="sm" onClick={onLogout} disabled={busy}>
            <LogOut className="h-3.5 w-3.5" />
            <span>{busy ? "Signing out…" : "Sign out"}</span>
          </Button>
        </div>
      ) : (
        <Button variant="outline" size="sm" className="shrink-0" onClick={onLogin} disabled={busy || !canAuth}>
          <LogIn className="h-3.5 w-3.5" />
          <span>{busy ? "Opening…" : "Continue with ChatGPT"}</span>
        </Button>
      )}
    </div>
  );
}
