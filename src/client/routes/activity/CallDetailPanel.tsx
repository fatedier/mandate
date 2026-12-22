import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, Copy, WrapText } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatDateTimeTitle, formatRelativeTime } from "@/lib/format";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { cn } from "@/lib/utils";
import { errorMessageText, unwrapErrorReason } from "@shared/error-reason";
import {
  cacheHitRate,
  formatCallDurationMs,
  formatShare,
  formatTokenCount,
  tokensPerSecond
} from "./activity-model";
import { buildCallDetailFields } from "./call-detail-fields";
import { formatExactTokens, tokenBreakdown, type TokenGroup } from "./format";
import { costDetail, costLabel, formatUsd } from "./money";
import { threadHref } from "@/lib/worker-href";
import { TOKEN_LABELS, threadLine, wakeLabel } from "./ledger-copy";
import { VerdictBox } from "./VerdictBox";
import { JudgementBox } from "./JudgementBox";
import { judgementOf } from "./judgement";
import type { ActivityCallDetail, ActivityCallDetailResponse } from "./types";
import { errorText } from "@shared/error-text";
import { LoadingLine, StateAction, StateMessage } from "@/components/ViewState";

/**
 * One call's whole record, in a panel that slides in from the right.
 *
 * It replaces an in-row expansion that animated `grid-template-rows` from 0fr
 * to 1fr. That grew the row, which pushed every row below it down the page —
 * including whatever the reader had opened the row to compare it against. A
 * panel takes its space from the side, so the list it was opened from does not
 * move at all.
 */
interface CallDetailPanelProps {
  callId: string | null;
  onClose: () => void;
}

export function CallDetailPanel({ callId, onClose }: CallDetailPanelProps) {
  const [detail, setDetail] = useState<ActivityCallDetail | null>(null);
  // "Today" for the judgement card's times: when this call was read. The
  // panel stays mounted with nothing open, past midnight too.
  const [readAt, setReadAt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // The log no longer has it (retention prunes old calls).
  const [missing, setMissing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { copied: copiedId, copy: copyId } = useCopyFeedback();

  useEffect(() => {
    if (!callId) return;
    let cancelled = false;
    const controller = new AbortController();
    // Deferred a tick so the state writes below land outside the effect body.
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      setMissing(false);
      setDetail(null);
      void fetch(api.activityCall(callId), { signal: controller.signal })
        .then(async (res) => {
          if (res.status === 404) {
            if (!cancelled) setMissing(true);
            return;
          }
          const payload = await readJson<Exclude<ActivityCallDetailResponse, { error: string }>>(res);
          if (!cancelled) {
            setReadAt(Date.now());
            setDetail(payload.call);
          }
        })
        .catch((err) => {
          if ((err as Error)?.name === "AbortError") return;
          if (!cancelled) setError(errorText(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [callId, attempt]);

  const fields = useMemo(() => (detail ? buildCallDetailFields(detail) : []), [detail]);
  const judgement = useMemo(() => (detail ? judgementOf(detail.metadata) : null), [detail]);
  const tokens = useMemo(() => (detail ? tokenBreakdown(detail) : []), [detail]);
  // Put `error` first when present so failed calls surface the raw error block
  // immediately; `metadata` and `usage` stay collapsed by default to keep the
  // drawer scannable.
  const sections = useMemo(
    () =>
      detail
        ? (
            [
              ["error", detail.error],
              ["metadata", detail.metadata],
              ["usage", detail.usage]
            ] as const
          ).filter(([, value]) => hasContent(value))
        : [],
    [detail]
  );
  // The same unwrapper the breakdown table's reason line reads through, not the
  // generic client one: wrapped provider failures record their message as
  // "Type validation failed: Value: {…}" with the provider's own sentence
  // nested inside, and `extractErrorMessage` answers with the wrapper's first
  // line. Two surfaces naming the same failure two different ways is worse
  // than either name on its own.
  const reason = detail?.error ? unwrapErrorReason(errorMessageText(detail.error)) : "";
  const displayId = detail?.id ?? callId ?? "";
  const primaryTitle = detail?.model || detail?.providerName || detail?.purpose || "LLM call";
  const showPurposePill = Boolean(detail?.purpose && primaryTitle !== detail.purpose);
  const hasSplitRows = (detail?.tokenSplit?.rows.length ?? 0) > 0;

  return (
    <Sheet
      open={callId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        data-call-detail
        className="w-full gap-0 p-0 shadow-2xl sm:max-w-[44rem]"
        aria-describedby={undefined}
      >
        <header className="flex flex-col gap-1 border-b border-border-soft px-5 py-3.5 pr-14">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle
              className={cn(
                "truncate text-sm leading-tight",
                detail?.model && "font-mono"
              )}
            >
              {primaryTitle}
            </SheetTitle>
            {showPurposePill && (
              <span className="max-w-full truncate rounded border border-border-soft bg-muted/40 px-1.5 py-0.5 text-2xs text-muted-foreground">
                {detail?.purpose}
              </span>
            )}
            {detail?.status && <StatusBadge status={detail.status} />}
          </div>
          {(displayId || detail?.providerName) && (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-chrome">
              {(detail?.providerName || (detail?.createdAt && readAt > 0)) && (
                <div className="flex min-w-0 max-w-full items-center gap-1.5">
                  {detail?.providerName && (
                    <span className="min-w-0 max-w-[12rem] truncate" title={detail.providerName}>
                      {detail.providerName}
                    </span>
                  )}
                  {detail?.providerName && detail?.createdAt && readAt > 0 && (
                    <span className="shrink-0 text-faint" aria-hidden>·</span>
                  )}
                  {detail?.createdAt && readAt > 0 && (
                    <time
                      className="shrink-0 whitespace-nowrap"
                      dateTime={detail.createdAt}
                      title={formatDateTimeTitle(detail.createdAt) || undefined}
                    >
                      {formatRelativeTime(detail.createdAt, readAt)}
                    </time>
                  )}
                </div>
              )}
              {displayId && (
                <div className="flex min-w-0 max-w-full items-center gap-1">
                  <p className="min-w-0 truncate font-mono text-2xs text-faint" title={displayId}>
                    {displayId}
                  </p>
                  <button
                    type="button"
                    onClick={() => void copyId(displayId)}
                    title={copiedId ? "Copied call ID" : "Copy call ID"}
                    aria-label={copiedId ? "Copied call ID" : "Copy call ID"}
                    className={cn(
                      "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:size-9",
                      copiedId && "text-phase-done"
                    )}
                  >
                    {copiedId ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
              )}
            </div>
          )}
        </header>
        <div className="min-h-0 flex-1 space-y-3.5 overflow-auto px-5 py-4">
          {loading ? (
            <LoadingLine />
          ) : missing ? (
            <StateMessage title="Call not found" action={<StateAction onClick={onClose}>Close</StateAction>}>
              It&apos;s no longer in the log.
            </StateMessage>
          ) : error ? (
            <StateMessage
              title="Couldn't load this call"
              detail={error}
              action={<StateAction onClick={() => setAttempt((n) => n + 1)}>Retry</StateAction>}
            />
          ) : detail ? (
            <>
              {/* Above the payloads, because the reason a call is being opened
                  is usually that it failed, and the unwrapped message is two
                  hundred lines of Zod output away inside `error`. */}
              {reason && (
                <div
                  data-call-error
                  // The fields card's radius and inset, so the two cards and
                  // the JSON sections below start their text on one edge.
                  className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5"
                >
                  <div className="label-micro text-destructive/80">Error</div>
                  <div className="mt-0.5 whitespace-pre-wrap break-words font-mono text-xs text-destructive/90">
                    {reason}
                  </div>
                </div>
              )}
              {detail.ledger?.verdict && <VerdictBox verdict={detail.ledger.verdict} model={detail.model} />}
              {judgement && <JudgementBox record={judgement} nowMs={readAt} />}

              <CallDetailKpiStrip detail={detail} readAt={readAt} />

              {(fields.length > 0 || tokens.length > 0 || detail.cost || detail.ledger) && (
                // Container queries, not `sm:`/`lg:`. The panel is a fixed
                // 44rem, so viewport breakpoints made the same panel three
                // narrow columns on a wide screen and two roomy ones on a
                // small screen — the column count tracking the window behind
                // it rather than its own width.
                <div className="@container">
                  <div
                    data-call-fields
                    className="@container grid grid-cols-2 gap-x-5 gap-y-3 rounded-lg border border-border-soft bg-panel px-4 py-3 @min-[40rem]:grid-cols-3 @min-[40rem]:gap-x-6"
                  >
                    <CallLedgerFields detail={detail} />
                    <CostBlock detail={detail} />
                    {!hasSplitRows && tokens.length > 0 && <TokenBlock groups={tokens} />}
                    {fields.map((field) => (
                      <Field key={field.label} label={field.label} value={field.value} mono={field.mono} />
                    ))}
                  </div>
                </div>
              )}
              {sections.map(([label, value]) => (
                <JsonSection key={`${detail.id}:${label}`} label={label} value={value} />
              ))}
              {sections.length === 0 && fields.length === 0 && tokens.length === 0 && (
                <div className="rounded-md border border-dashed border-border-soft px-3 py-6 text-center text-sm text-muted-foreground">
                  No payload data.
                </div>
              )}
            </>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function CallDetailKpiStrip({
  detail,
  readAt
}: {
  detail: ActivityCallDetail;
  readAt: number;
}) {
  const failed = detail.status === "failed";
  const amount = costLabel(detail.cost);
  const cached = cacheHitRate(detail.inputTokens, detail.cacheReadTokens);
  const rate = failed ? null : tokensPerSecond(detail.outputTokens, detail.latencyMs);
  const hasTokens = detail.inputTokens != null || detail.outputTokens != null;

  const costSub =
    detail.cost?.source === "reported"
      ? "Provider reported"
      : detail.cost?.source === "unpriced"
        ? "No model price"
        : detail.cost?.source === "included"
          ? "Subscription"
          : detail.cost?.source === "free"
            ? "Free tier"
            : detail.cost && amount
              ? "Estimated rate"
              : "No cost data";

  return (
    <div className="@container">
      <div
        data-slot="call-detail-kpi"
        className="num grid grid-cols-2 gap-2 @min-[32rem]:grid-cols-4"
      >
        <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border-soft bg-panel px-3 py-2">
          <span className="label-micro text-chrome">Cost</span>
          <span className="truncate text-sm font-semibold text-foreground">{amount || "—"}</span>
          <span className="truncate text-2xs text-faint">{costSub}</span>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border-soft bg-panel px-3 py-2">
          <span className="label-micro text-chrome">Tokens</span>
          <span className="truncate text-sm font-semibold text-foreground">
            {hasTokens
              ? `${formatTokenCount(detail.inputTokens)} → ${formatTokenCount(detail.outputTokens)}`
              : "—"}
          </span>
          <span className="truncate text-2xs text-faint">
            {cached !== null
              ? `${formatShare(cached)} cached`
              : hasTokens
                ? "Cache unreported"
                : "No tokens"}
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border-soft bg-panel px-3 py-2">
          <span className="label-micro text-chrome">Latency</span>
          <span className="truncate text-sm font-semibold text-foreground">
            {detail.latencyMs != null ? formatCallDurationMs(detail.latencyMs) : "—"}
          </span>
          <span className="truncate text-2xs text-faint">
            {detail.ttftMs != null ? `TTFT ${formatCallDurationMs(detail.ttftMs)}` : "No first token"}
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border-soft bg-panel px-3 py-2">
          <span className="label-micro text-chrome">Speed</span>
          <span className="truncate text-sm font-semibold text-foreground">
            {rate !== null ? `${rate.toFixed(1)} tok/s` : "—"}
          </span>
          <span className="truncate text-2xs text-faint">
            {detail.reasoningTokens
              ? `${formatExactTokens(detail.reasoningTokens)} reasoning`
              : detail.createdAt && readAt > 0
                ? formatRelativeTime(detail.createdAt, readAt)
                : detail.status}
          </span>
        </div>
      </div>
    </div>
  );
}

/** What the call cost and its merged token breakdown; for an Unpriced call,
 *  what its name looks like and where its price is set. */
export function CostBlock({ detail }: { detail: ActivityCallDetail }) {
  const cost = detail.cost;
  if (!cost) return null;
  const amount = costLabel(cost);
  const { lines, action } = costDetail(cost, {
    model: detail.model,
    providerId: detail.providerId ?? detail.providerName,
    providerName: detail.providerName,
    suggestion: detail.priceSuggestion ?? null
  });
  if (!amount && !lines.length) return null;
  const split = detail.tokenSplit?.rows ?? [];
  const totalInput = detail.inputTokens ?? 0;
  const totalTokens = (detail.inputTokens ?? 0) + (detail.outputTokens ?? 0);
  const cached = cacheHitRate(detail.inputTokens, detail.cacheReadTokens);

  return (
    <div data-call-cost className="col-span-full min-w-0 space-y-1.5 border-b border-border-soft pb-3">
      <div className="flex items-baseline justify-between gap-2">
        <div className="label-micro text-chrome">
          {split.length > 0 ? "Token & cost breakdown" : "cost"}
        </div>
        {amount && <div className="num text-xs font-medium text-foreground">{amount}</div>}
      </div>
      {split.length > 0 && (
        <div className="num overflow-x-auto rounded-md border border-border-soft/80 bg-background/40">
          <table className="w-full border-collapse text-2xs">
            <thead>
              <tr className="border-b border-border-soft text-faint">
                <th className="px-2.5 py-1 text-left font-medium">Type</th>
                <th className="px-2.5 py-1 text-right font-medium">Tokens</th>
                <th className="hidden px-2.5 py-1 text-right font-medium @min-[26rem]:table-cell">Note</th>
                <th className="px-2.5 py-1 text-right font-medium">Cost</th>
              </tr>
            </thead>
            <tbody>
              {split.map((row) => {
                const note =
                  row.kind === "output"
                    ? detail.reasoningTokens
                      ? `${formatExactTokens(detail.reasoningTokens)} reasoning`
                      : "—"
                    : totalInput > 0
                      ? `${formatShare((row.tokens / totalInput) * 100)} of in`
                      : "—";
                return (
                  <tr key={row.kind} data-cost-split-row className="border-b border-border-soft/60 last:border-b-0">
                    <td className="px-2.5 py-1 text-foreground/85">{SPLIT_LABELS[row.kind]}</td>
                    <td className="px-2.5 py-1 text-right text-muted-foreground">
                      {row.tokens.toLocaleString("en-US")}
                    </td>
                    <td className="hidden px-2.5 py-1 text-right text-faint @min-[26rem]:table-cell">
                      {note}
                    </td>
                    <td className="px-2.5 py-1 text-right font-medium text-foreground/85">
                      {row.micros < 100 ? "<$0.0001" : formatUsd(row.micros, true)}
                    </td>
                  </tr>
                );
              })}
              {totalTokens > 0 && (
                <tr className="border-t border-border-soft bg-muted/30 font-medium text-foreground">
                  <td className="px-2.5 py-1">Total</td>
                  <td className="px-2.5 py-1 text-right">{totalTokens.toLocaleString("en-US")}</td>
                  <td className="hidden px-2.5 py-1 text-right font-normal text-faint @min-[26rem]:table-cell">
                    {cached !== null ? `${formatShare(cached)} cache hit` : ""}
                  </td>
                  <td className="px-2.5 py-1 text-right">{amount || "—"}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {lines.map((line) => (
        <div key={line} className="text-2xs text-muted-foreground">{line}</div>
      ))}
      {action && (
        <NavButton
          to={action.href}
          className="hit relative inline-flex text-2xs text-foreground underline decoration-border underline-offset-[3px] hover:text-muted-foreground pointer-coarse:min-h-11 pointer-coarse:items-center"
        >
          {action.label}
        </NavButton>
      )}
    </div>
  );
}

const SPLIT_LABELS = {
  cache_write: TOKEN_LABELS.cacheWrite,
  cache_read: TOKEN_LABELS.cacheRead,
  output: TOKEN_LABELS.output,
  uncached_input: TOKEN_LABELS.uncachedInput
} as const;

/** Whose call it was and what woke it, with a way to its thread. */
export function CallLedgerFields({ detail }: { detail: ActivityCallDetail }) {
  const ledger = detail.ledger;
  if (!ledger) return null;
  const href = ledger.link === null ? null
    : ledger.link.to === "agent" ? "/agent"
      : ledger.link.to === "worker" ? `${threadHref(ledger.link.threadId)}?worker=${encodeURIComponent(ledger.link.workerId)}`
        : threadHref(ledger.link.threadId);
  return (
    <>
      {/* Full-width context header so long thread titles do not truncate
          beside an empty third column and the thread link stays aligned. */}
      <div className="col-span-full flex min-w-0 items-start justify-between gap-3 border-b border-border-soft pb-2.5">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="label-micro text-chrome">{ledger.inThread ? "thread" : "agent"}</div>
          <div className="break-words text-xs leading-snug text-foreground/85" title={threadLine(ledger)}>
            {threadLine(ledger)}
          </div>
        </div>
        {href && (
          <NavButton
            to={href}
            className="hit relative mt-2 inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-2xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-10"
          >
            Open the thread
            <ChevronRight className="size-3" aria-hidden />
          </NavButton>
        )}
      </div>
      {ledger.wakeKey && <Field label="woke for" value={wakeLabel(ledger.wakeKey)} mono={false} />}
    </>
  );
}

function Field({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="label-micro text-chrome">{label}</div>
      {/* A value of several lines (the models a call skipped) keeps them. */}
      <div className={cn("text-xs text-foreground/85", value.includes("\n") ? "whitespace-pre-line break-all" : "truncate", mono && "font-mono")} title={value}>
        {value}
      </div>
    </div>
  );
}

/**
 * The token counts, as the two containments they are: cached is part of input,
 * reasoning is part of output. Shown when a call has tokens without a detailed
 * `tokenSplit` pricing breakdown.
 */
export function TokenBlock({ groups }: { groups: TokenGroup[] }) {
  return (
    <div className="col-span-full min-w-0 space-y-1 border-b border-border-soft pb-3">
      <div className="label-micro text-chrome">tokens</div>
      {groups.length === 0 ? (
        <div className="font-mono text-xs text-foreground/85">—</div>
      ) : (
        <div className="grid gap-x-8 gap-y-1 @min-[26rem]:grid-cols-2">
          {groups.map((group) => (
            <div key={group.label} className="min-w-0">
              <div className="flex items-baseline justify-between gap-3">
                <span className="label-micro text-chrome">{group.label}</span>
                <span className="num text-xs font-semibold text-foreground">
                  {formatExactTokens(group.value)}
                </span>
              </div>
              {group.part && (
                <div className="flex items-baseline justify-between gap-3">
                  <span className="label-micro text-faint">{group.part.label}</span>
                  <span className="num text-2xs text-muted-foreground">
                    {formatExactTokens(group.part.value)}
                    {group.part.share !== null && (
                      <span className="ml-2 text-faint">{formatShare(group.part.share)}</span>
                    )}
                  </span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const COLLAPSE_LINE_THRESHOLD = 40;

function JsonSection({ label, value }: { label: string; value: unknown }) {
  const isError = label === "error";
  const formatted = formatJson(value);
  const sizeLabel = describeSize(value, formatted);
  const lineCount = formatted.split("\n").length;
  // Error payloads open by default (unless unusually long); secondary raw
  // metadata/usage payloads start collapsed so the drawer stays scannable.
  const [sectionOpen, setSectionOpen] = useState(
    () => isError && lineCount <= COLLAPSE_LINE_THRESHOLD
  );
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [wrapped, setWrapped] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 640px)").matches
  );
  const { copied, copy } = useCopyFeedback();

  // Keep DOM `open` aligned with `sectionOpen` even if a DOM implementation
  // (e.g. happy-dom) toggles `<details>` before delegated button handlers run.
  const syncDetailsOpen = () => {
    if (detailsRef.current && detailsRef.current.open !== sectionOpen) {
      detailsRef.current.open = sectionOpen;
    }
  };

  const handleCopy = async (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    syncDetailsOpen();
    await copy(formatted);
  };

  const handleToggleWrap = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    syncDetailsOpen();
    setWrapped((prev) => !prev);
  };

  return (
    <section
      className={cn(
        "overflow-hidden rounded-lg border bg-panel",
        isError ? "border-destructive/40" : "border-border-soft"
      )}
    >
      {/* `group` on the <details>, which carries `open`: on the summary,
          group-open never matched and the chevron never turned. */}
      <details
        ref={detailsRef}
        open={sectionOpen}
        onToggle={syncDetailsOpen}
        className="group"
      >
        <summary
          onClick={(event) => {
            event.preventDefault();
            setSectionOpen((prev) => !prev);
          }}
          className={cn(
            "flex cursor-pointer select-none items-center justify-between gap-2 px-4 py-2 outline-none pointer-coarse:py-2 [&::-webkit-details-marker]:hidden",
            isError ? "bg-destructive/5" : "bg-muted/30",
            "hover:bg-muted/45"
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            {/* Shown on a short section too: it opens unfolded, but its header
                still folds it, and a hidden chevron left a folded one looking
                like nothing. */}
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
            <span
              className={cn(
                "label-micro",
                isError ? "text-destructive" : "text-foreground/70"
              )}
            >
              {label}
            </span>
            {sizeLabel && (
              <span className="num font-mono text-2xs text-muted-foreground">{sizeLabel}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1 pointer-coarse:gap-2">
            <button
              type="button"
              aria-pressed={wrapped}
              onClick={handleToggleWrap}
              title={wrapped ? "Disable line wrapping" : "Wrap long lines"}
              aria-label={wrapped ? "Disable line wrapping" : "Wrap long lines"}
              className={cn(
                "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors pointer-coarse:size-9",
                wrapped
                  ? "bg-sel text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <WrapText className="h-3.5 w-3.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={handleCopy}
              title={copied ? "Copied" : "Copy JSON"}
              aria-label={copied ? "Copied" : "Copy JSON"}
              className={cn(
                "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground pointer-coarse:size-9",
                copied && "text-phase-done"
              )}
            >
              {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
            </button>
          </div>
        </summary>
        <pre
          className={cn(
            "scrollbar-drag max-h-[26rem] overflow-auto px-4 py-3 text-xs leading-relaxed",
            wrapped && "whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
          )}
        >
          <code>{highlightJson(formatted)}</code>
        </pre>
      </details>
    </section>
  );
}

function hasContent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return true;
}

function describeSize(value: unknown, formatted: string): string | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object") {
    const keys = Object.keys(value as object).length;
    return `${keys} key${keys === 1 ? "" : "s"}`;
  }
  const bytes = new Blob([formatted]).size;
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Light-touch JSON syntax highlighting. Operates on JSON.stringify output so
 *  the token shapes are predictable. Distinguishes object keys, strings,
 *  numbers, booleans, and null with muted accent colors that read in both
 *  light and dark themes. */
function highlightJson(text: string): ReactNode {
  const out: ReactNode[] = [];
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false)\b|\b(null)\b/g;
  let last = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const [whole, str, colon, num, bool, nul] = match;
    if (str) {
      if (colon) {
        out.push(
          <span key={key++} className="text-phase-working">
            {str}
          </span>
        );
        out.push(colon);
      } else {
        out.push(
          <span key={key++} className="text-phase-done">
            {str}
          </span>
        );
      }
    } else if (num) {
      out.push(
        <span key={key++} className="text-phase-design">
          {num}
        </span>
      );
    } else if (bool) {
      out.push(
        <span key={key++} className="text-amber">
          {bool}
        </span>
      );
    } else if (nul) {
      out.push(
        <span key={key++} className="text-muted-foreground">
          {nul}
        </span>
      );
    } else {
      out.push(whole);
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "succeeded" ? "ok" : status === "running" ? "info" : "error";
  return (
    <span
      className={cn(
        "label-micro inline-flex items-center rounded-md border px-1.5 py-0.5",
        tone === "ok"
          ? "border-phase-done/25 bg-phase-done/12 text-phase-done"
          : tone === "info"
            ? "border-phase-working/25 bg-phase-working/12 text-phase-working"
            : "border-destructive/25 bg-destructive/12 text-destructive"
      )}
    >
      {status}
    </span>
  );
}
