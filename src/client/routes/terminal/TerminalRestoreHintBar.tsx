import { useState } from "react";
import { Check, Copy, CornerDownLeft, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { TerminalRestoreHintDto } from "@shared/api-contracts";

function formatShortTime(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Passive recovery banner shown above a freshly restored terminal pane.
 *  Never executes commands: the user chooses Copy, Fill (without Enter), or Dismiss. */
export function TerminalRestoreHintBar({
  hint,
  canSendInput = true,
  onFill,
  onDismiss
}: {
  hint: TerminalRestoreHintDto;
  /** False while the terminal WebSocket is connecting, reconnecting, or errored. */
  canSendInput?: boolean;
  onFill: (command: string) => void;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const fillableCommand = hint.resumeCommand;
  const displayCommand = fillableCommand || hint.lastCommand;
  if (!displayCommand) return null;

  const seenTime = formatShortTime(hint.lastSeenAt);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(displayCommand);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div
      data-slot="terminal-restore-hint"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft bg-panel px-3 py-1.5 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-sel px-1.5 py-0.5 text-2xs font-medium text-primary-soft">
          <RotateCcw aria-hidden className="size-3" />
          <span>Last cmd{seenTime ? ` · ${seenTime}` : ""}</span>
        </span>
        <code
          title={displayCommand}
          className="min-w-0 flex-1 truncate rounded border border-border-soft bg-code-bg px-2 py-0.5 font-mono text-2xs text-foreground"
        >
          {displayCommand}
        </code>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button type="button" variant="outline" size="xs" onClick={() => void handleCopy()}>
          {copied ? <Check aria-hidden className="size-3 text-live" /> : <Copy aria-hidden className="size-3" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </Button>
        {fillableCommand && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!canSendInput}
            title={canSendInput ? "Insert resume command into prompt without pressing Enter" : "Waiting for terminal connection"}
            onClick={() => onFill(fillableCommand)}
          >
            <CornerDownLeft aria-hidden className="size-3" />
            <span>Fill</span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Dismiss last command hint"
          title="Dismiss"
          onClick={onDismiss}
        >
          <X aria-hidden className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
