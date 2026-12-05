import { formatClockMinutes } from "@/lib/format";
import { formatCallDurationMs } from "./activity-model";
import { apiLabelForCall } from "./format";
import type { ActivityCallDetail } from "./types";

interface CallDetailField {
  label: string;
  value: string;
  /** An identifier (model, hash, url) in mono; anything else in the body font. */
  mono: boolean;
}

/**
 * The fields the detail panel shows above the raw payloads.
 *
 * A plain module rather than a helper inside the component, so a test can
 * call it on a call's metadata after retention has reduced it (`phase` must
 * still be there).
 */
export function buildCallDetailFields(detail: ActivityCallDetail): CallDetailField[] {
  const scope = detail.scopeId
    ? `${detail.scopeType ?? ""} · ${detail.scopeId}`
    : detail.scopeType ?? "";
  const metadata = detail.metadata as Record<string, unknown> | null | undefined;
  const phase = metadata && typeof metadata.phase === "string" ? metadata.phase : "";
  const candidates: Array<Omit<CallDetailField, "mono"> & { mono?: boolean }> = [
    {
      label: "provider name",
      value: detail.providerName
    },
    // The API the call spoke; the family the server runs a model as is an
    // internal name (anthropic, openai-compatible, kilo) and stays out.
    { label: "API", value: apiLabelForCall(detail) },
    { label: "model", value: detail.model ?? "" },
    // The paused models the call went past before this one, one per line.
    { label: "skipped", value: skippedModels(metadata) },
    // What Mandate asked for vs what the provider said it ran at.
    { label: "service tier", value: serviceTierValue(metadata, detail.serviceTier) },
    // Tokens are deliberately absent: they are two containments rather than one
    // value, so they get their own block. See `tokenBreakdown`.
    // Empty when the call predates the column or the provider never answered,
    // and the builder drops empty fields — so an old call shows no row at all
    // rather than a zero that reads as an instant first token.
    {
      label: "TTFT",
      value: detail.ttftMs === null || detail.ttftMs === undefined
        ? ""
        : formatCallDurationMs(detail.ttftMs)
    },
    { label: "scope", value: scope },
    { label: "phase", value: phase },
    { label: "base url", value: detail.baseURL ?? "" }
  ];
  // A field with nothing in it is noise in a grid that is already three
  // columns wide.
  return candidates
    .filter((candidate) => candidate.value.trim().length > 0)
    .map((candidate) => ({ ...candidate, mono: candidate.mono ?? true }));
}

/** `model, paused until 14:05` for each paused model a call skipped, one per
 *  line; empty when it skipped none. */
function skippedModels(metadata: Record<string, unknown> | null | undefined): string {
  const skipped = metadata?.pausedSkipped;
  if (!Array.isArray(skipped)) return "";
  return skipped
    .filter((entry): entry is { model: string; until: string } =>
      typeof entry === "object" && entry !== null
      && typeof (entry as { model?: unknown }).model === "string"
      && typeof (entry as { until?: unknown }).until === "string")
    .map((entry) => `${entry.model}, paused until ${formatClockMinutes(entry.until)}`)
    .join("\n");
}

/** Formats the requested and provider-returned service tiers for Activity:
 *  shows only the returned tier when nothing special was requested, collapses
 *  equivalent requested/returned pairs (including OpenAI's "priority" / "fast"
 *  alias) to one label, and shows `requested → returned` when they differ. */
function serviceTierValue(
  metadata: Record<string, unknown> | null | undefined,
  returnedTier: string | null | undefined
): string {
  const requestedRaw = metadata && typeof metadata.requestedServiceTier === "string"
    ? metadata.requestedServiceTier.trim().toLowerCase()
    : "";
  const returned = typeof returnedTier === "string" ? returnedTier.trim() : "";
  if (!requestedRaw) return returned;
  const requested = requestedRaw === "priority" ? "fast" : requestedRaw;
  if (!returned) return `${requested} (requested)`;
  const returnedLower = returned.toLowerCase();
  const same = returnedLower === requestedRaw
    || returnedLower === requested
    || (requested === "fast" && returnedLower === "priority");
  return same ? requested : `${requested} → ${returned}`;
}
