import type { AgentMessageContent } from "../../../shared/agent-message-types.js";
import { endsItsTurn, type AgentStore, type AgentMessage } from "./agent-store.js";
import { limitToolText } from "./tool-result-format.js";
import { prepareAiSdkMessages } from "./wake-message-adapter.js";
import { isModelOnlySource } from "../../../shared/agent-message-types.js";
import { positiveNumberOrNull } from "../../../shared/positive-number.js";

interface CompressionConfig {
  thresholdTokens: number;
}

interface CompressionGateTokenSignal {
  /** Last successful wake-step LLM input-token count for this thread. */
  previousInputTokens?: number | null;
  /** Max agent_messages.seq included in that previous wake-step prompt. */
  previousPromptMaxSeq?: number | null;
  /** When true, also evaluate the active SQLite transcript estimate alongside
   *  `previousInputTokens + newMessages` and gate on whichever is higher (used
   *  when an external ACP CLI silently compacted or a cold session may replay
   *  the full transcript, without suppressing an already over-budget measured
   *  projection). */
  alsoCheckActiveEstimate?: boolean;
}

type CompressionGateEstimateStrategy =
  | "active_message_estimate"
  | "active_message_estimate_after_compression"
  | "previous_input_plus_new_messages";

interface CompressionGateDecision {
  shouldCompress: boolean;
  triggerTokens: number;
  thresholdTokens: number;
  strategy: CompressionGateEstimateStrategy;
  estimatedActiveTokens: number;
  previousInputTokens: number | null;
  previousPromptMaxSeq: number | null;
  newMessageTokens: number | null;
  projectedTokens: number | null;
}

interface SummarizerResult {
  summaryText: string;
}

type Summarizer = (messages: AgentMessage[], threadId: string) => Promise<SummarizerResult>;

interface CompressionDeps {
  agentStore: AgentStore;
  summarizer: Summarizer;
  /** The pane read cursors: what was summarized away no longer counts as seen. */
  cursors: { resetThread(threadId: string): void };
  /** The compression threshold this run was gated on: keeps the retention
   *  budget smaller than the window it is retained into. */
  thresholdTokens: number;
  /** The window's size as the gate measured it against that threshold, when
   *  it had the provider's count of the last prompt to go by: recorded on the
   *  summary for the transcript to say. Never the plain estimate. */
  measuredTokens?: number;
  /** An idle compaction's tag, written on its summary (idle compaction). */
  summaryTag?: { trigger: "idle"; idleMinutes: number };
  /** Active wake ID when compaction runs during a wake (`beforeModelCallHook`
   *  or `compactBeforeFullReplay`); absent for idle and manual compactions. */
  wakeId?: string;
}

interface CompressionRunResult {
  summaryMessage: AgentMessage;
  replacedRange: [number, number];
  replacedCount: number;
  /** What this compression took out of the model's context: memory
   *  extraction reads exactly these, so each message is read once. */
  hiddenMessages: AgentMessage[];
}

const COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const TOKEN_ESTIMATE_SAFETY_MARGIN = 1.15;
const NON_LATIN_RE = /[\u2E80-\u9FFF\uA000-\uA4FF\uAC00-\uD7AF\uF900-\uFAFF\u{20000}-\u{2FA1F}]/gu;
const CJK_SURROGATE_HIGH_RE = /[\uD840-\uD87E][\uDC00-\uDFFF]/g;

export function estimateMessagesTokens(messages: AgentMessage[]): number {
  const modelMessages = prepareAiSdkMessages(messages, { includeImages: false });
  let rawTokens = 0;
  for (const message of modelMessages) {
    rawTokens += estimateStringTokens(JSON.stringify(message));
  }
  return Math.ceil(rawTokens * TOKEN_ESTIMATE_SAFETY_MARGIN);
}

/** A text's size in tokens, estimated as the compressor estimates messages. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(estimateStringTokens(text) * TOKEN_ESTIMATE_SAFETY_MARGIN);
}

function estimateStringTokens(text: string): number {
  return Math.ceil(estimateStringChars(text) / CHARS_PER_TOKEN_ESTIMATE);
}

function estimateStringChars(text: string): number {
  if (text.length === 0) return 0;
  const nonLatinCount = (text.match(NON_LATIN_RE) ?? []).length;
  if (nonLatinCount === 0) return text.length;
  const cjkSurrogates = (text.match(CJK_SURROGATE_HIGH_RE) ?? []).length;
  const codePointLength = text.length - cjkSurrogates;
  return codePointLength + nonLatinCount * (CHARS_PER_TOKEN_ESTIMATE - 1);
}

function messageRange(message: AgentMessage): [number, number] {
  if (message.content.type !== "summary") return [message.seq, message.seq];
  const [start, end] = message.content.replacedRange;
  return start <= end ? [start, end] : [end, start];
}

function messageReplacedCount(message: AgentMessage): number {
  return message.content.type === "summary" ? message.content.replacedCount : 1;
}

function compressionRange(messages: AgentMessage[]): [number, number] {
  const ranges = messages.map(messageRange);
  return [
    Math.min(...ranges.map(([start]) => start)),
    Math.max(...ranges.map(([, end]) => end))
  ];
}

export function getCompressionGateDecision(
  messages: AgentMessage[],
  config: CompressionConfig,
  tokenSignal: CompressionGateTokenSignal = {}
): CompressionGateDecision {
  const estimate = estimateCompressionGateTokens(messages, tokenSignal);
  // Assigned onto the estimate, not spread from it: a spread would read its
  // whole-window figure, which is worked out only when asked for.
  return Object.assign(estimate, {
    thresholdTokens: config.thresholdTokens,
    shouldCompress: estimate.triggerTokens >= config.thresholdTokens
  });
}

interface CompactionSelection {
  toSummarize: AgentMessage[];
  toHideFromPrompt: AgentMessage[];
  retainedUserMessages: AgentMessage[];
}

interface CompactionOptions {
  /** Retention budget in this module's token estimate. Defaults to the flat cap. */
  maxTokens?: number;
}

function selectMessagesForCompaction(
  messages: AgentMessage[],
  options: CompactionOptions = {}
): CompactionSelection {
  // Order matters: the retained set must be final before toHideFromPrompt is
  // derived from it. replacedCount is counted off toHideFromPrompt, so dropping
  // a retained entry afterwards would hide a turn nobody counted as replaced.
  const retainedUserMessages = selectRecentUserMessagesForCompaction(messages, options.maxTokens);
  const retained = new Set(retainedUserMessages);
  return {
    // The summariser gets the whole active window. Filtering it here used to
    // hide runtime context from the summary, which cost it the environment the
    // conversation happened in. Staleness is handled downstream instead:
    // ensurePromptContextMessages re-injects a fresh snapshot after compression.
    toSummarize: messages,
    toHideFromPrompt: messages.filter((message) => !retained.has(message)),
    retainedUserMessages
  };
}

function selectRecentUserMessagesForCompaction(
  messages: AgentMessage[],
  maxTokens = COMPACT_USER_MESSAGE_MAX_TOKENS
): AgentMessage[] {
  const selected: AgentMessage[] = [];
  let selectedTokens = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (!isRetainableUserMessage(message)) continue;

    const nextTokens = estimateMessagesTokens([message]);
    if (selected.length > 0 && selectedTokens + nextTokens > maxTokens) break;
    selected.push(message);
    selectedTokens += nextTokens;
    if (selectedTokens >= maxTokens) break;
  }

  return selected.reverse();
}

/** What starting a compaction by hand answers: it started; the window holds
 *  nothing a summary would replace; a turn has the thread; one started by
 *  hand is already in flight. */
export type ManualCompactionOutcome = "started" | "nothing" | "running" | "compacting";

/** Whether a selection would hide anything a summary can stand for. */
function hidesSomething(selection: CompactionSelection): boolean {
  return selection.toSummarize.length > 0 && selection.toHideFromPrompt.some(isSummarizableForCompression);
}

/** Whether compacting this window now would do anything: the check
 *  runCompression makes before it calls the summariser, for a caller that
 *  must answer "nothing to compact" without starting one. */
export function hasSomethingToCompact(messages: AgentMessage[], thresholdTokens: number): boolean {
  return hidesSomething(selectMessagesForCompaction(messages, { maxTokens: retentionBudgetTokens(thresholdTokens) }));
}

/** How many times a compaction reads the window: once, and once more when a
 *  message was deleted while the summariser ran. */
const COMPRESSION_READS = 2;

export async function runCompression(deps: CompressionDeps, threadId: string): Promise<CompressionRunResult | null> {
  const retentionBudget = retentionBudgetTokens(deps.thresholdTokens);
  let active: AgentMessage[];
  let selection: ReturnType<typeof selectMessagesForCompaction>;
  let result: Awaited<ReturnType<Summarizer>>;
  for (let read = 1; ; read += 1) {
    active = deps.agentStore.getActiveMessages(threadId);
    selection = selectMessagesForCompaction(active, {
      maxTokens: retentionBudget
    });
    if (!hidesSomething(selection)) return null;

    // The summariser reads the whole window, runtime context included (it needs
    // what was on screen), but not a plan reminder: its copy of the plan is
    // stale by the time the fresh one is appended after the summary. Nor the
    // note after a cut-off reply: an instruction for that one next step.
    result = await deps.summarizer(
      selection.toSummarize.filter((m) => m.source !== "plan-reminder" && m.source !== "output-limit"),
      threadId
    );
    // A message deleted while the summariser ran (the owner's own, not yet
    // answered) is in what it read: written now, the summary would give its
    // words back to the model. The window is read again and summarised
    // without it; deleted again meanwhile, this compaction writes nothing.
    // Model-only rows are not looked at: retention removes superseded ones.
    const left = new Set(deps.agentStore.getActiveMessages(threadId).map((message) => message.id));
    if (active.every((message) => isModelOnlySource(message.source) || left.has(message.id))) break;
    if (read >= COMPRESSION_READS) return null;
  }
  const summaryText = normalizeCompressionSummaryText(result.summaryText);
  const replacedRange = compressionRange(selection.toSummarize);
  // Count what this summary actually replaces, which is what gets hidden — not
  // everything the summariser read. Since the summariser started seeing the
  // whole active window, `toSummarize` also contains the turns that survive;
  // counting those made a retained turn count twice on the next compression,
  // once as its own live row and once inside the prior summary's count.
  const replacedCount = selection.toHideFromPrompt.reduce(
    (count, message) => count + messageReplacedCount(message),
    0
  );
  // A row written while the summariser ran (a voice transcript in the personal
  // agent's thread) will sit behind the summary, out of the window too. Read now,
  // with nothing awaited between here and the append, it is exactly the rows
  // the summary will cover beyond the window it read.
  const lastSeenSeq = active.reduce((max, message) => Math.max(max, message.seq), 0);
  const arrivedMeanwhile = deps.agentStore.getMessagesSince(threadId, lastSeenSeq)
    .filter((message) => message.role !== "system");
  // What this compaction compacted itself, as its boundary says: every row it
  // hides, the late ones included; the previous summary it folds in brings
  // that summary's count into `replacedCount`, and none into this.
  const compactedCount = selection.toHideFromPrompt.filter((message) => message.content.type !== "summary").length
    + arrivedMeanwhile.length;

  // Append the summary as a normal timeline event so UI pagination and
  // since=seq catch-up can recover it. Active model history is derived at
  // read time from appended compression summaries; older thread rows are not
  // updated or deleted.
  // Stored as role:"user" (not "system") so the LLM-facing message stream
  // contains only user/assistant/tool turns. role:"system" mid-conversation
  // is rejected by Anthropic and treated as an instruction by OpenAI — both
  // are wrong for what is really a historical-summary marker. We keep
  // source:"compression" as metadata so the UI can render it distinctly
  // and so the wake-loop can wrap the summary text with a prefix when
  // building the LLM prompt.
  // Highest seq of a completed assistant reply (`endsItsTurn`) or prior summary
  // in the pre-compaction window. When compaction repeats inside the same
  // active wake (or its recovery chain), carry forward the prior summary's
  // `lastCompletedTurnSeq` so earlier unanswered messages in the current batch
  // stay pending; idle and manual compactions always close at the boundary seq.
  const lastCompletedBoundary = active.findLast(
    (message) => endsItsTurn(message) || message.content.type === "summary"
  );
  const currentWake = deps.wakeId ? deps.agentStore.getWakeById?.(deps.wakeId) : null;
  const activeWakeIds = deps.wakeId
    ? [deps.wakeId, ...(currentWake?.metadata?.recovery?.wakeIds ?? [])]
    : [];
  const priorSummaryContent =
    lastCompletedBoundary?.content.type === "summary" ? lastCompletedBoundary.content : null;
  const sameWakePriorSummary =
    priorSummaryContent !== null &&
    typeof priorSummaryContent.wakeId === "string" &&
    activeWakeIds.includes(priorSummaryContent.wakeId);
  const lastCompletedTurnSeq =
    lastCompletedBoundary === undefined
      ? 0
      : sameWakePriorSummary &&
          typeof priorSummaryContent.lastCompletedTurnSeq === "number" &&
          Number.isFinite(priorSummaryContent.lastCompletedTurnSeq)
        ? priorSummaryContent.lastCompletedTurnSeq
        : lastCompletedBoundary.seq;
  const content: Extract<AgentMessageContent, { type: "summary" }> = {
    type: "summary",
    summary: summaryText,
    replacedRange,
    replacedCount,
    compactedCount,
    retained: buildRetainedEntries(selection.retainedUserMessages, retentionBudget),
    lastCompletedTurnSeq,
    ...(deps.wakeId ? { wakeId: deps.wakeId } : {}),
    ...(deps.measuredTokens ? { tokensBefore: deps.measuredTokens } : {}),
    ...(deps.summaryTag ?? {})
  };
  const summary = deps.agentStore.appendMessage({
    threadId, role: "user", source: "compression",
    content
  });
  // Summarized-away messages may have held the pane lines the read cursor still
  // assumes the agent can see. Drop them so the next read_pane returns in full.
  deps.cursors.resetThread(threadId);
  // The rows written while the summariser ran leave with the hidden ones, so
  // extraction still reads them once.
  return {
    summaryMessage: summary,
    replacedRange,
    replacedCount,
    hiddenMessages: [...selection.toHideFromPrompt, ...arrivedMeanwhile]
  };
}

/** A retained turn is referenced by id so the append-only log stays the single
 *  source of truth. The one exception is a turn that alone blows the budget:
 *  the selection loop always keeps the newest retainable turn regardless of
 *  size, and keeping a 180k-token paste whole would leave compression with
 *  nothing to reclaim. Those carry a truncated copy instead. */
function buildRetainedEntries(
  messages: AgentMessage[],
  maxTokens: number
): Array<{ id: string; truncatedText?: string }> {
  return messages.map((message) => {
    if (message.content.type !== "text") return { id: message.id };
    const text = message.content.text;
    const limited = limitToolText(text, retainedTextCharBudget(text, maxTokens));
    // Nothing was actually cut, so there is nothing to substitute: reference the
    // row by id and store no copy. Skipping this check is how a "truncated" copy
    // ends up byte-identical to the row it references.
    if (!limited.truncated) return { id: message.id };
    // limitToolText appends its "... [truncated N chars]" notice after the cut,
    // so just above the budget the notice costs more than the cut saves and the
    // copy comes out no shorter than the row. Storing that is strictly worse
    // than referencing the row.
    if (limited.text.length >= text.length) return { id: message.id };
    return { id: message.id, truncatedText: limited.text };
  });
}

/** The retention budget has to fit inside the window it is retained into. With
 *  a flat 20_000 tokens and a threshold in the 3k-25k band — a reasonable
 *  setting for a 32k-context local model — a compression puts back more user
 *  text than the entire threshold allows: the window is still over threshold
 *  with an identical retained set, so the next wake step compresses again, and
 *  the next, appending a summary row every time. A quarter of the threshold
 *  leaves room for the summary and for the turns that follow it. */
function retentionBudgetTokens(thresholdTokens: number): number {
  if (!Number.isFinite(thresholdTokens) || thresholdTokens <= 0) {
    return COMPACT_USER_MESSAGE_MAX_TOKENS;
  }
  return Math.min(COMPACT_USER_MESSAGE_MAX_TOKENS, Math.floor(thresholdTokens / 4));
}

/** The budget is a count of this module's token estimate, but limitToolText cuts
 *  by raw character count, and the two disagree: estimateStringChars weighs one
 *  CJK character as 4, and estimateMessagesTokens then applies a 1.15 safety
 *  margin. Cutting by raw length would let a Chinese paste through at ~4.6x the
 *  budget. Convert the budget into however many raw characters THIS text can
 *  afford. The newest retainable turn is kept whatever its size, so this is the
 *  only bound on how much of an oversized paste survives — it takes the same
 *  clamped budget as the selection, or a small threshold would still be blown
 *  by a single turn. */
function retainedTextCharBudget(text: string, maxTokens: number): number {
  const budgetEffectiveChars = Math.floor(
    (maxTokens * CHARS_PER_TOKEN_ESTIMATE) / TOKEN_ESTIMATE_SAFETY_MARGIN
  );
  const effective = estimateStringChars(text);
  if (effective <= budgetEffectiveChars) return text.length;
  return Math.max(1, Math.floor(budgetEffectiveChars * (text.length / effective)));
}

function isRetainableUserMessage(message: AgentMessage): boolean {
  if (message.role !== "user") return false;
  if (message.source === "compression") return false;
  if (isModelOnlySource(message.source)) return false;
  return message.content.type === "text";
}

function isSummarizableForCompression(message: AgentMessage): boolean {
  return !isModelOnlySource(message.source);
}

/** The model finished normally but wrote nothing. A glitch of that call, not of
 *  the request, so compression gives it one more try on the same model. */
export class EmptyCompressionSummaryError extends Error {
  constructor() {
    super("compression produced empty summary");
    this.name = "EmptyCompressionSummaryError";
  }
}

export function normalizeCompressionSummaryText(summaryText: string): string {
  const text = summaryText.trim();
  if (!text) {
    throw new EmptyCompressionSummaryError();
  }
  return text;
}

function estimateCompressionGateTokens(
  messages: AgentMessage[],
  tokenSignal: CompressionGateTokenSignal
): Omit<CompressionGateDecision, "shouldCompress" | "thresholdTokens"> {
  // The whole window's estimate converts and measures every message: a long
  // window's few milliseconds, every step. Most steps decide on the previous
  // prompt's count and the new messages, so it is worked out only when a
  // fallback decides on it or a caller reads it (a compaction records it).
  let whole: number | undefined;
  const estimatedActive = () => (whole ??= estimateMessagesTokens(messages));
  const previousInputTokens = positiveNumberOrNull(tokenSignal.previousInputTokens);
  const previousPromptMaxSeq = positiveNumberOrNull(tokenSignal.previousPromptMaxSeq);
  if (previousInputTokens === null || previousPromptMaxSeq === null) {
    const estimatedActiveTokens = estimatedActive();
    return {
      triggerTokens: estimatedActiveTokens,
      strategy: "active_message_estimate",
      estimatedActiveTokens,
      previousInputTokens,
      previousPromptMaxSeq,
      newMessageTokens: null,
      projectedTokens: null
    };
  }

  // If a compression summary was appended after the previous prompt, the old
  // input token count described pre-compression history. Fall back to the
  // active-message estimate rather than double-counting replaced content.
  const historyWasCompressedAfterPreviousPrompt = historyWasCompressedAfterPrompt(messages, previousPromptMaxSeq);
  if (historyWasCompressedAfterPreviousPrompt) {
    const estimatedActiveTokens = estimatedActive();
    return {
      triggerTokens: estimatedActiveTokens,
      strategy: "active_message_estimate_after_compression",
      estimatedActiveTokens,
      previousInputTokens,
      previousPromptMaxSeq,
      newMessageTokens: null,
      projectedTokens: null
    };
  }

  const newMessages = messages.filter((message) => message.seq > previousPromptMaxSeq);
  const newMessageTokens = estimateMessagesTokens(newMessages);
  const projectedTokens = previousInputTokens + newMessageTokens;
  if (tokenSignal.alsoCheckActiveEstimate) {
    const estimatedActiveTokens = estimatedActive();
    if (estimatedActiveTokens > projectedTokens) {
      return {
        triggerTokens: estimatedActiveTokens,
        strategy: "active_message_estimate",
        estimatedActiveTokens,
        previousInputTokens,
        previousPromptMaxSeq,
        newMessageTokens,
        projectedTokens
      };
    }
  }
  return {
    triggerTokens: projectedTokens,
    strategy: "previous_input_plus_new_messages",
    get estimatedActiveTokens() { return estimatedActive(); },
    previousInputTokens,
    previousPromptMaxSeq,
    newMessageTokens,
    projectedTokens
  };
}

function historyWasCompressedAfterPrompt(messages: AgentMessage[], previousPromptMaxSeq: number): boolean {
  return messages.some((message) =>
    message.seq > previousPromptMaxSeq && message.source === "compression"
  );
}
