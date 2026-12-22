import type { AgentMessageContent } from "./agent-message-types.js";

/** What a `model-switch` row records: an automatic fallback transition (or
 *  return to the primary model) involving an ACP execution boundary. */
export interface ModelSwitchNotice {
  fromRef: string;
  toRef: string;
  fromLabel: string;
  toLabel: string;
  fromKind: "acp" | "native";
  toKind: "acp" | "native";
  reason: string;
  /** True when the thread is sticky-locked on `toRef` until compaction, a new
   *  thread, or a manual switch back to Default. */
  sticky: boolean;
  /** True when returning to the primary model after a temporary API bridge or
   *  when a sticky fallback unlocks back to the Default primary model. */
  returned?: boolean;
  /** True when emitted as part of background idle compaction (not conversation activity). */
  idle?: boolean;
}

const METADATA_KEY = "modelSwitch";

export function formatModelSwitchText(notice: Pick<ModelSwitchNotice, "fromLabel" | "toLabel" | "reason" | "returned">): string {
  const reasonSuffix = notice.reason ? ` (${notice.reason})` : "";
  if (notice.returned) {
    return `Returned to ${notice.toLabel}${reasonSuffix}`;
  }
  return `Switched from ${notice.fromLabel} to ${notice.toLabel}${reasonSuffix}`;
}

export function modelSwitchMetadata(notice: ModelSwitchNotice): Record<string, unknown> {
  return { [METADATA_KEY]: { ...notice } };
}

export function modelSwitchOf(content: AgentMessageContent): ModelSwitchNotice | null {
  if (content.type !== "text") return null;
  const raw = content.metadata?.[METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.fromRef !== "string" ||
    typeof r.toRef !== "string" ||
    typeof r.fromLabel !== "string" ||
    typeof r.toLabel !== "string" ||
    (r.fromKind !== "acp" && r.fromKind !== "native") ||
    (r.toKind !== "acp" && r.toKind !== "native") ||
    typeof r.reason !== "string" ||
    typeof r.sticky !== "boolean"
  ) {
    return null;
  }
  return {
    fromRef: r.fromRef,
    toRef: r.toRef,
    fromLabel: r.fromLabel,
    toLabel: r.toLabel,
    fromKind: r.fromKind,
    toKind: r.toKind,
    reason: r.reason,
    sticky: r.sticky,
    ...(typeof r.returned === "boolean" ? { returned: r.returned } : {}),
    ...(typeof r.idle === "boolean" ? { idle: r.idle } : {})
  };
}

/** Returns the message ID of the active sticky-lock `model-switch` notice in a
 *  transcript, or null when no sticky lock is active. When `activeStickyRef`
 *  is provided from the thread model state, matches only the committed sticky
 *  model (ignoring failed intermediate ACP notices or temporary bridges). */
export function findLatestStickySwitchId(
  messages: ReadonlyArray<{ id: string; role: string; source: string; content: AgentMessageContent }>,
  activeStickyRef?: string | null
): string | null {
  if (activeStickyRef === null) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "system" || m.source !== "model-switch") continue;
    const notice = modelSwitchOf(m.content);
    if (!notice) continue;
    if (notice.sticky && !notice.returned) {
      if (activeStickyRef === undefined || notice.toRef === activeStickyRef) return m.id;
      continue;
    }
    if (notice.reason === "after compaction" || notice.reason === "manual") return null;
  }
  return null;
}
