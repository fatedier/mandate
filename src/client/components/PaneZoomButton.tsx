import { Maximize2, Minimize2, PanelRightClose } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface Props {
  zoomed: boolean;
  onClick: () => void;
  className?: string;
  /** Which pane it belongs to, for the shell's shortcuts and tests. */
  kind?: string;
}

function isApplePlatform(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

/** A side pane's whole-row button: the pane takes the row (the chat folds
 *  away) and gives it back. Drawn and named as what it does to the pane. */
export function PaneZoomButton({ zoomed, onClick, className, kind = "worker" }: Props) {
  const label = zoomed ? "Restore panel" : "Maximize panel";
  const shortcut = isApplePlatform() ? "⌘⇧Enter" : "Ctrl+Shift+Enter";
  const Icon = zoomed ? Minimize2 : Maximize2;
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={cn("text-chrome hover:text-foreground pointer-coarse:min-w-9", className)}
      data-pane-zoom={kind}
      aria-label={label}
      aria-pressed={zoomed}
      aria-keyshortcuts="Meta+Shift+Enter Control+Shift+Enter"
      title={`${label} · ${shortcut}`}
      onClick={onClick}
    >
      <Icon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

/** A side pane's collapse button, mirroring the left sidebar's PanelLeftClose:
 *  hides the panel while keeping its open tabs intact. */
export function PaneCloseButton({ onClick, className, label = "Hide panel" }: {
  onClick: () => void;
  className?: string;
  label?: string;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      data-slot="panel-close"
      className={cn("text-chrome hover:text-foreground pointer-coarse:min-w-9", className)}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <PanelRightClose className="size-3.5" aria-hidden="true" />
    </Button>
  );
}
