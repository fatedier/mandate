import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Non-blocking notice shown only when tmux is missing: chat still works,
 *  coding workers need tmux for visible terminals. */
export function TmuxBanner({
  checking,
  onRecheck,
  className = ""
}: {
  checking: boolean;
  onRecheck: () => void;
  className?: string;
}) {
  return (
    <div
      data-slot="tmux-missing-banner"
      role="status"
      className={`flex items-start justify-between gap-3 rounded-lg border border-amber/35 bg-amber/10 px-3 py-2.5 text-xs leading-5 text-amber ${className}`.trim()}
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0">
          <p>
            <strong className="font-semibold">tmux isn't installed.</strong>{" "}
            You can still chat now, but coding workers need tmux to run visible terminals.
          </p>
          <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px]">
            <span>
              macOS:{" "}
              <code className="rounded bg-amber/15 px-1 py-0.5 font-mono text-[11px]">brew install tmux</code>
            </span>
            <span>
              Ubuntu/Debian:{" "}
              <code className="rounded bg-amber/15 px-1 py-0.5 font-mono text-[11px]">sudo apt install tmux</code>
            </span>
          </p>
        </div>
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={checking}
        onClick={onRecheck}
        className="shrink-0 border-amber/35 bg-transparent text-amber hover:bg-amber/15 hover:text-amber"
      >
        {checking ? "Checking…" : "Re-check"}
      </Button>
    </div>
  );
}
