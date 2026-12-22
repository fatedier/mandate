import { useState } from "react";
import type { ThreadModelDto } from "@shared/api-contracts";
import { formatModelSwitchText, type ModelSwitchNotice } from "@shared/model-switch";
import { useApi } from "@/hooks/useApi";
import { api } from "@/lib/api-paths";
import { selectFreshThreadModel, useThreadModelsStore } from "@/store/thread-models";
import { ContextBoundary } from "./ContextBoundary";

/** Inline transcript boundary shown when automatic fallback switches (or
 *  returns) a thread across an ACP boundary, with a quick switch-back action
 *  while the fallback is still sticky-locked on this thread. */
export function ModelSwitchBoundary({
  threadId,
  notice,
  canSwitchBack = true
}: {
  threadId: string;
  notice: ModelSwitchNotice;
  canSwitchBack?: boolean;
}) {
  const request = useApi();
  const [switching, setSwitching] = useState(false);
  const [switchedBack, setSwitchedBack] = useState(false);
  const threadModel = useThreadModelsStore((s) => selectFreshThreadModel(s, threadId));
  const stillSticky = threadModel === undefined
    ? !switchedBack
    : threadModel.stickyFallback?.ref === notice.toRef;

  const handleSwitchBack = () => {
    if (switching || !stillSticky) return;
    setSwitching(true);
    void useThreadModelsStore
      .getState()
      .queueWrite(threadId, async () => {
        const ticket = useThreadModelsStore.getState().ticket(threadId);
        const r = await request<{ model: ThreadModelDto }>("PUT", api.agentThreadModel(threadId), { model: null });
        if (r) {
          useThreadModelsStore.getState().put(threadId, r.model, ticket);
          setSwitchedBack(true);
        }
      })
      .finally(() => setSwitching(false));
  };

  const baseText = formatModelSwitchText(notice);
  const detail = notice.returned
    ? baseText
    : `${baseText}${notice.sticky ? " · locked for this thread" : ""}`;

  return (
    <ContextBoundary title={`${notice.fromRef} → ${notice.toRef}`}>
      <span data-slot="model-switch-notice" className="inline-flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
        <span>{detail}</span>
        {canSwitchBack && notice.sticky && !notice.returned && stillSticky && (
          <button
            type="button"
            disabled={switching}
            onClick={handleSwitchBack}
            className="underline decoration-dotted underline-offset-2 text-muted-foreground hover:text-foreground disabled:opacity-60 disabled:no-underline cursor-pointer disabled:cursor-default"
          >
            {switching ? "Switching…" : "Switch back"}
          </button>
        )}
      </span>
    </ContextBoundary>
  );
}
