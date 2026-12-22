import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Link2, LogIn, LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyTextToClipboard } from "@/lib/clipboard";
import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { cn } from "@/lib/utils";
import type { CodexAuthStatus, CodexLoginMode, CodexLoginSession } from "./codex-login-flow";

/** Where a ChatGPT plan's usage and limits are seen and managed. */
const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

/** Why a ChatGPT plan cannot be used until it is signed in again. */
export const CHATGPT_NO_PLAN_TEXT = "This sign-in did not allow ChatGPT plan usage. Sign in again and allow it.";

/** Inline waiting panel shared by Settings → Providers and FirstRunOnboarding:
 *  shows the copyable/openable sign-in URL, an optional paste-back callback URL
 *  input for remote/different-browser environments, and a Cancel control. */
export function CodexPendingPanel({
  session,
  onSubmitCallback,
  onCancel
}: {
  session: CodexLoginSession;
  onSubmitCallback: (callbackUrl: string) => void;
  onCancel: () => void;
}) {
  const [pasteOpen, setPasteOpen] = useState(session.mode === "link" || !session.opened);
  const [callbackInput, setCallbackInput] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const showPaste = session.mode === "link" || !session.opened || pasteOpen || Boolean(session.callbackError);
  const busyAction = session.submittingCallback || session.cancelling || session.finishing;
  const heading = session.finishing
    ? "Completing sign-in…"
    : session.mode === "browser" && session.opened
      ? "Browser opened — waiting for sign-in…"
      : "Open this link in your browser to sign in";

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(session.url);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (!ok) {
      setCopied(false);
      setCopyFailed(true);
      copyTimerRef.current = setTimeout(() => setCopyFailed(false), 2200);
      return;
    }
    setCopyFailed(false);
    setCopied(true);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!callbackInput.trim() || busyAction) return;
    onSubmitCallback(callbackInput);
  };

  return (
    <div
      data-slot="codex-pending-panel"
      className="flex w-full min-w-0 max-w-full flex-col gap-2.5 overflow-hidden rounded-lg border border-border-soft bg-panel p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 font-medium text-foreground">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary animate-live" />
          <span className="truncate">{heading}</span>
        </div>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel} disabled={busyAction}>
          {session.cancelling ? "Cancelling…" : "Cancel"}
        </Button>
      </div>

      <div className="flex min-w-0 items-center gap-1.5 rounded-md border border-border-soft bg-background py-1 pl-2.5 pr-1">
        <span
          data-slot="codex-auth-url"
          title={session.url}
          className="min-w-0 flex-1 select-all truncate font-mono text-[11px] text-muted-foreground"
        >
          {session.url}
        </span>
        <Button type="button" variant="outline" size="xs" onClick={() => void handleCopy()}>
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          <span>{copied ? "Copied" : copyFailed ? "Select URL" : "Copy"}</span>
        </Button>
        <Button variant="outline" size="xs" asChild>
          <a href={session.url} target="_blank" rel="noopener noreferrer">
            <ExternalLink className="size-3" />
            <span>Open</span>
          </a>
        </Button>
      </div>

      {!showPaste ? (
        <button
          type="button"
          data-slot="codex-show-paste"
          onClick={() => setPasteOpen(true)}
          className="hit relative self-start text-left text-xs text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground pointer-coarse:min-h-8"
        >
          Can't reach localhost after signing in? Paste callback URL
        </button>
      ) : (
        <form onSubmit={handleSubmit} className="flex flex-col gap-1.5 border-t border-border-soft pt-2.5">
          <label htmlFor={`codex-callback-${session.requestId}`} className="text-xs text-muted-foreground">
            If your browser lands on an unreachable <span className="font-mono text-foreground">127.0.0.1</span> page after signing in, paste that full address here:
          </label>
          <div className="flex min-w-0 items-center gap-1.5">
            <input
              id={`codex-callback-${session.requestId}`}
              type="text"
              data-slot="codex-callback-input"
              value={callbackInput}
              onChange={(event) => setCallbackInput(event.target.value)}
              placeholder="http://127.0.0.1:1455/auth/callback?code=..."
              disabled={busyAction}
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9"
              {...DISABLE_TEXT_ASSIST_PROPS}
            />
            <Button
              type="submit"
              size="sm"
              data-slot="codex-callback-submit"
              disabled={!callbackInput.trim() || busyAction}
              className="shrink-0"
            >
              {session.submittingCallback ? "Completing…" : "Complete"}
            </Button>
          </div>
          {session.callbackError ? (
            <p data-slot="codex-callback-error" role="alert" className="text-xs text-destructive">
              {session.callbackError}
            </p>
          ) : null}
        </form>
      )}
    </div>
  );
}

export function CodexAuthBox({
  auth,
  busy,
  canAuth,
  session = null,
  saveFirstText = "Save provider first",
  onLogin,
  onSubmitCallback,
  onCancelLogin,
  onLogout
}: {
  auth?: CodexAuthStatus;
  busy: boolean;
  canAuth: boolean;
  session?: CodexLoginSession | null;
  saveFirstText?: string;
  onLogin: (mode: CodexLoginMode) => void;
  onSubmitCallback?: (callbackUrl: string) => void;
  onCancelLogin?: () => void;
  onLogout: () => void;
}) {
  const configured = Boolean(auth?.configured);
  const statusText = session
    ? "Signing in with ChatGPT…"
    : configured
      ? auth?.email || auth?.accountId || "Signed in"
      : "Not signed in";
  const detail = session
    ? ""
    : configured
      ? ""
      : auth?.status === "reauth"
        ? "Sign in again"
        : auth?.status === "noPlan"
          ? CHATGPT_NO_PLAN_TEXT
          : canAuth
            ? ""
            : saveFirstText;

  return (
    // A line in its setting row, not a box of its own inside it.
    <div className="flex w-full min-w-0 max-w-full flex-col gap-2.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div
            className={cn(
              "truncate text-sm font-medium",
              configured && !session ? "text-foreground" : "text-muted-foreground"
            )}
          >
            {statusText}
          </div>
          {detail ? (
            /* The plan's refusal is a sentence to read whole, not a label to cut. */
            <div className={cn("text-xs text-muted-foreground", auth?.status === "noPlan" && !configured ? "" : "truncate")}>
              {detail}
            </div>
          ) : null}
        </div>
        {session ? null : configured ? (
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
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => onLogin("link")}
              disabled={busy || !canAuth}
            >
              <Link2 className="h-3.5 w-3.5" />
              <span>Use link</span>
            </Button>
            <Button
              variant="default"
              size="sm"
              className="shrink-0"
              onClick={() => onLogin("browser")}
              disabled={busy || !canAuth}
            >
              <LogIn className="h-3.5 w-3.5" />
              <span>{busy ? "Opening…" : "Continue with ChatGPT"}</span>
            </Button>
          </div>
        )}
      </div>
      {session && onSubmitCallback && onCancelLogin ? (
        <CodexPendingPanel
          key={session.requestId}
          session={session}
          onSubmitCallback={onSubmitCallback}
          onCancel={onCancelLogin}
        />
      ) : null}
    </div>
  );
}
