import type { AgentMessageContent } from "./agent-message-types.js";

/** What an `acp-compaction` system row records: an external ACP CLI compacted
 *  its own session context internally during a turn. Drawn inline as a
 *  `ContextBoundary`, never sent to LLMs. */
export interface AcpCompactionNotice {
  providerName: string;
  model: string;
  preset?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  /** Highest contiguous active message seq handed to memory extraction for
   *  this CLI compaction, used as a restart-safe watermark against duplicates. */
  extractedThroughSeq?: number;
}

const METADATA_KEY = "acpCompaction";

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

export function formatAcpCompactionText(
  notice: Pick<AcpCompactionNotice, "providerName" | "tokensBefore" | "tokensAfter">
): string {
  const actor = notice.providerName.trim() || "CLI";
  const before = positiveInt(notice.tokensBefore);
  const after = positiveInt(notice.tokensAfter);
  if (before && after) {
    return `Context compacted by ${actor} (${formatCompactTokens(before)} → ${formatCompactTokens(after)} tokens)`;
  }
  if (before) {
    return `Context compacted by ${actor} at ${formatCompactTokens(before)} tokens`;
  }
  if (after) {
    return `Context compacted by ${actor} (now ${formatCompactTokens(after)} tokens)`;
  }
  return `Context compacted by ${actor}`;
}

export function acpCompactionMetadata(notice: AcpCompactionNotice): Record<string, unknown> {
  return { [METADATA_KEY]: { ...notice } };
}

export function acpCompactionOf(content: AgentMessageContent): AcpCompactionNotice | null {
  if (content.type !== "text") return null;
  const raw = content.metadata?.[METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.providerName !== "string" || typeof r.model !== "string") return null;
  const tokensBefore = positiveInt(r.tokensBefore);
  const tokensAfter = positiveInt(r.tokensAfter);
  const extractedThroughSeq = positiveInt(r.extractedThroughSeq);
  return {
    providerName: r.providerName,
    model: r.model,
    ...(typeof r.preset === "string" && r.preset ? { preset: r.preset } : {}),
    ...(tokensBefore ? { tokensBefore } : {}),
    ...(tokensAfter ? { tokensAfter } : {}),
    ...(extractedThroughSeq ? { extractedThroughSeq } : {})
  };
}
