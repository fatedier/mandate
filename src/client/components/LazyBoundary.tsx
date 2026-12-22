import { Component, Suspense, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { StateAction, StateMessage } from "@/components/ViewState";

interface BoundaryProps {
  /** Changing this key clears a caught error (e.g. navigating to another route or tab). */
  resetKey?: string;
  /** Render the error inside a fixed dialog overlay (for modal routes outside AppShell). */
  overlay?: boolean;
  onReload?: () => void;
  onDismiss?: () => void;
  dismissLabel?: string;
  children: ReactNode;
}

interface BoundaryState {
  error: Error | null;
  resetKey: string | undefined;
}

class ChunkErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null, resetKey: this.props.resetKey };
  // Route-backed overlays have no Radix trigger, so capture the focused element
  // on mount and restore it when the error dialog closes (matching RouteDialog).
  private readonly opener: Element | null = typeof document === "undefined" ? null : document.activeElement;
  // At most one dismiss per resetKey so Close + Escape before popstate cannot pop twice.
  private dismissed = false;

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { error: null, resetKey: props.resetKey };
    }
    return null;
  }

  override componentDidUpdate(prevProps: BoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey) {
      this.dismissed = false;
    }
  }

  override render(): ReactNode {
    if (this.state.error) {
      const reload = this.props.onReload ?? (() => window.location.reload());
      const dismissOnce = this.props.onDismiss
        ? () => {
            if (this.dismissed) return;
            this.dismissed = true;
            this.props.onDismiss?.();
          }
        : undefined;
      const message = (
        <StateMessage
          title="Couldn't load this view."
          detail={this.state.error.message || null}
          action={(
            <div className="flex items-center gap-4">
              <StateAction onClick={reload}>Reload</StateAction>
              {dismissOnce ? <StateAction onClick={dismissOnce}>{this.props.dismissLabel ?? "Close"}</StateAction> : null}
            </div>
          )}
        >
          The app may have updated or the connection dropped.
        </StateMessage>
      );
      if (this.props.overlay) {
        return (
          <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) dismissOnce?.(); }}>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
                <DialogPrimitive.Content
                  aria-label="Failed to load view"
                  aria-describedby={undefined}
                  data-slot="lazy-error"
                  onEscapeKeyDown={(event) => { if (event.repeat) event.preventDefault(); }}
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    const from = this.opener;
                    if (from instanceof HTMLElement && from.isConnected) from.focus();
                  }}
                  className="w-full max-w-md rounded-lg border border-border bg-panel p-5 shadow-lg outline-none"
                >
                  <DialogPrimitive.Title className="sr-only">Couldn&apos;t load this view</DialogPrimitive.Title>
                  {message}
                </DialogPrimitive.Content>
              </DialogPrimitive.Overlay>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
        );
      }
      return (
        <div data-slot="lazy-error" className="px-5 py-6">
          {message}
        </div>
      );
    }
    return this.props.children;
  }
}

/** Wraps a lazy-loaded route or panel tab so a failed chunk fetch keeps the
 *  surrounding shell usable instead of blanking the app. */
export function LazyBoundary({
  resetKey,
  overlay = false,
  fallback = null,
  onReload,
  onDismiss,
  dismissLabel,
  children
}: {
  resetKey?: string;
  overlay?: boolean;
  fallback?: ReactNode;
  onReload?: () => void;
  onDismiss?: () => void;
  dismissLabel?: string;
  children: ReactNode;
}) {
  return (
    <ChunkErrorBoundary resetKey={resetKey} overlay={overlay} onReload={onReload} onDismiss={onDismiss} dismissLabel={dismissLabel}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}
