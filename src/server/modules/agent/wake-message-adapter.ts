import { type JSONValue, type ModelMessage, type ToolResultPart } from "ai";
import { formatAgentTime } from "../../platform/time/agent-time.js";
import type { AgentMessage, AgentMessageAttachment } from "./agent-store.js";
import {
  isToolImageResultContent,
  type AssistantContent,
  type ToolImageResultContent
} from "../../../shared/agent-message-types.js";
export { isToolImageResultContent };
import { limitToolText } from "./tool-result-format.js";
import { workerMessageMetadata } from "../../../shared/worker-message.js";
import { subagentTaskOf } from "../../../shared/subagent-task.js";
import { answersOf, questionInOneLine, writtenBeforeOf } from "../../../shared/questions.js";
import { mentionsOf } from "../../../shared/mentions.js";
import { pageQuotesOf } from "../../../shared/page-quotes.js";
import { mentionModelLines } from "./mentions.js";
import { runtimeContextKind } from "./wake-runtime-context.js";
import { isRecord } from "../../../shared/guards.js";
import { renderQuestionsClearedNote } from "./clear-worker-questions.js";
import { questionsClearedOf } from "../../../shared/questions-cleared.js";
import { readImageBase64 } from "./message-image-blobs.js";

/** What the model is given of one tool result inline. A longer one is saved
 *  to a file at the call (tool-output-spool.ts), so this cut, made at every
 *  rebuild, only reaches results stored before that. */
export const MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS = 30_000;

type ToolResultOutput =
  | { type: "text"; value: string }
  | { type: "json"; value: JSONValue }
  | {
      type: "content";
      value: Array<
        | { type: "text"; text: string }
        | { type: "file"; data: { type: "data"; data: string }; mediaType: string; filename?: string }
      >;
    }
  | { type: "error-text"; value: string };

/** What of a model's earlier steps the receiving model gets back. */
export interface ReplayTarget {
  includeProviderState?: boolean;
  /** The model id the history goes to: a step's stored provider state
   *  (reasoning items, encrypted content, signatures) is replayed only when
   *  that model wrote it, whatever the provider; any other model, and a step
   *  that does not say who wrote it, gets the visible step. Unset: as stored. */
  replayTo?: string;
  /** The receiving model's id, when it needs its reasoning back on every
   *  step (needsReasoningPlaceholder): a step not replayed with its provider
   *  state and written by another model (or not saying who wrote it) opens
   *  with a one-space reasoning part. Its own steps never do. */
  reasoningPlaceholderFor?: string;
  /** The provider-options key the receiving package reads a step's stored
   *  state under (the Open Responses package's name). A step stored on
   *  @ai-sdk/openai keeps its item ids and encrypted reasoning under
   *  `openai`; replayed, they are copied under this key, where it has none. */
  providerStateKey?: string;
}

interface PrepareAiSdkMessageOptions extends ReplayTarget {
  includeImages: boolean;
  /** What to send in an image's place, told by the image and the message it
   *  is in (one made small enough for a model, model-images.ts); null, or
   *  unset, sends it as stored. */
  imageForModel?: (image: { id: string; data: string; blobId?: string; mediaType: string }, messageId: string) => { data: string; mediaType: string } | null;
  /** Data directory holding externalized per-thread image blobs (`blobId`). */
  imageDataDir?: string | null;
  includeToolResultImages?: boolean;
  /** The zone the model reads times in: each incoming message opens with the
   *  time it arrived, and a tool result that finished long after the last
   *  time shown ends with its own. Unset: no times. */
  timeZone?: string;
  /** A line the model reads after each input the thread wakes to
   *  (INPUT_NOTE_SOURCES, and the personal agent's relayed words), never
   *  after the user's own: a duty thread's rule for the reply that ends its
   *  turn. Added as the history is built, never stored. */
  inputNote?: string;
  /** Per-call model-only notes (such as personal-chat lookup nudges) appended
   *  to matching tool_result outputs for the duration of the active wake.
   *  Added as the history is built, never stored. */
  toolResultNotes?: ReadonlyMap<string, string>;
}

/** The inputs an input note follows: what wakes a thread, besides the user. */
const INPUT_NOTE_SOURCES: ReadonlySet<AgentMessage["source"]> = new Set<AgentMessage["source"]>([
  "alarm", "pane-monitor", "command-monitor", "schedule", "worker-message", "worker-report",
  "thread-notice", "command-result", "subagent-result"
]);

function takesInputNote(m: AgentMessage): boolean {
  if (m.role !== "user" || m.content.type !== "text" || runtimeContextKind(m) !== null) return false;
  return INPUT_NOTE_SOURCES.has(m.source) || (m.source === "user" && Boolean(m.content.relay));
}

/** An incoming message ends with the note. */
function withNote(message: ModelMessage, note: string): ModelMessage {
  if (message.role !== "user") return message;
  if (typeof message.content === "string") return { ...message, content: `${message.content}\n\n${note}` };
  const lastText = message.content.findLastIndex((part) => part.type === "text");
  if (lastText === -1) return { ...message, content: [...message.content, { type: "text", text: note }] };
  return { ...message, content: message.content.map((part, i) => (i === lastText && part.type === "text" ? { ...part, text: `${part.text}\n\n${note}` } : part)) };
}

/** How long after the last time shown a tool result shows its own. */
const TOOL_RESULT_TIME_GAP_MS = 5 * 60_000;

export function prepareAiSdkMessages(
  active: AgentMessage[],
  opts: PrepareAiSdkMessageOptions
): ModelMessage[] {
  const nonSystem = modelVisibleContextMessages(active.filter((m) => m.role !== "system"));
  const resultByCallId = new Map<string, AgentMessage>();
  for (const m of nonSystem) {
    if (m.role !== "tool" || m.content.type !== "tool_result") continue;
    if (!resultByCallId.has(m.content.toolCallId)) {
      resultByCallId.set(m.content.toolCallId, m);
    }
  }

  const ordered: AgentMessage[] = [];
  for (const m of nonSystem) {
    // A result goes in right after the call that asked for it, below.
    if (m.role === "tool" && m.content.type === "tool_result") continue;

    if (m.role === "assistant" && m.content.type === "assistant" && (m.content.toolCalls?.length ?? 0) > 0) {
      const resultMessages: AgentMessage[] = [];
      let hasEveryResult = true;
      for (const tc of m.content.toolCalls ?? []) {
        const result = resultByCallId.get(tc.toolCallId);
        if (!result) {
          hasEveryResult = false;
          break;
        }
        resultMessages.push(result);
      }

      if (!hasEveryResult) {
        const text = m.content.text?.trim();
        if (text) {
          ordered.push({
            ...m,
            content: { type: "assistant", text }
          });
        }
        continue;
      }

      ordered.push(m);
      ordered.push(...resultMessages);
      continue;
    }

    ordered.push(m);
  }

  const note = opts.inputNote;
  const build = (m: AgentMessage): ModelMessage[] => {
    const prepared = toAiSdkMessages(m, opts);
    return note && takesInputNote(m) ? prepared.map((message) => withNote(message, note)) : prepared;
  };
  const timeZone = opts.timeZone;
  if (!timeZone) return ordered.flatMap(build);
  // Every time comes from what is stored, so a history reads the same each
  // time it is built and its prompt cache holds.
  let lastShownMs: number | null = null;
  return ordered.flatMap((m) => {
    const prepared = build(m);
    const shownMs = timeShownOn(m, lastShownMs);
    const label = shownMs === null ? null : formatAgentTime(shownMs, timeZone);
    if (shownMs === null || label === null) return prepared;
    lastShownMs = lastShownMs === null ? shownMs : Math.max(lastShownMs, shownMs);
    return prepared.map((message) => withTime(message, `[${label}]`));
  });
}

/** The time a message shows the model, or null for none: an incoming
 *  message its arrival (runtime context and summaries none), a tool result
 *  its own when it finished long after the last time shown. */
function timeShownOn(m: AgentMessage, lastShownMs: number | null): number | null {
  const c = m.content;
  if (m.role === "user" && c.type === "text" && runtimeContextKind(m) === null) {
    const at = Date.parse(c.arrivedAt ?? m.createdAt);
    return Number.isFinite(at) ? at : null;
  }
  if (m.role === "tool" && c.type === "tool_result") {
    const at = Date.parse(m.createdAt);
    if (!Number.isFinite(at)) return null;
    return lastShownMs === null || at - lastShownMs >= TOOL_RESULT_TIME_GAP_MS ? at : null;
  }
  return null;
}

/** An incoming message opens with its time; a tool result ends with it. */
function withTime(message: ModelMessage, stamp: string): ModelMessage {
  if (message.role === "user") {
    if (typeof message.content === "string") return { ...message, content: `${stamp}\n${message.content}` };
    const [first, ...rest] = message.content;
    return first?.type === "text"
      ? { ...message, content: [{ ...first, text: `${stamp}\n${first.text}` }, ...rest] }
      : { ...message, content: [{ type: "text", text: stamp }, ...message.content] };
  }
  if (message.role === "tool") {
    return {
      ...message,
      content: message.content.map((part) => part.type === "tool-result" ? { ...part, output: appendTextToToolOutput(part.output, stamp) } : part)
    };
  }
  return message;
}

function appendTextToToolOutput(output: ToolResultOutput, text: string): ToolResultOutput;
function appendTextToToolOutput(output: ToolResultPart["output"], text: string): ToolResultPart["output"];
function appendTextToToolOutput(output: ToolResultPart["output"], text: string): ToolResultPart["output"] {
  switch (output.type) {
    case "text":
    case "error-text":
      return { ...output, value: `${output.value}\n\n${text}` };
    case "json":
      return { type: "text", value: `${JSON.stringify(output.value)}\n\n${text}` };
    case "content":
      return { ...output, value: [...output.value, { type: "text", text }] };
    default:
      return output;
  }
}

function modelVisibleContextMessages(messages: AgentMessage[]): AgentMessage[] {
  const keepContextIndexes = new Set<number>();
  let latestInitialIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    if (runtimeContextKind(messages[i]!) === "initial") {
      latestInitialIndex = i;
    }
  }

  if (latestInitialIndex >= 0) keepContextIndexes.add(latestInitialIndex);

  const runtimeWindowStart = latestInitialIndex >= 0 ? latestInitialIndex + 1 : 0;
  for (let i = runtimeWindowStart; i < messages.length; i++) {
    if (runtimeContextKind(messages[i]!) === "update") keepContextIndexes.add(i);
  }

  return messages.filter((message, index) => {
    if (runtimeContextKind(message) === null) return true;
    return keepContextIndexes.has(index);
  });
}

/** A message the user's personal agent wrote for them says so to the model, as the
 *  page's "via <name>" label says it to a person. */
function relayLine(content: Extract<AgentMessage["content"], { type: "text" }>): string {
  if (!content.relay) return "";
  return content.relay.name ? `[via ${content.relay.name}, the user's personal agent]\n` : "[via the user's personal agent]\n";
}

function toAiSdkMessages(m: AgentMessage, opts: PrepareAiSdkMessageOptions): ModelMessage[] {
  const c = m.content;

  if (m.role === "user") {
    if (c.type === "summary") {
      return [{ role: "user", content: `[Compressed conversation summary]\n${c.summary}` }];
    }
    if (c.type === "text") {
      // A subagent's task is headed by who handed it over, as a worker's
      // message is by its worker.
      const subagentTask = m.source === "subagent-task" ? subagentTaskOf(c) : null;
      if (subagentTask) {
        const where = subagentTask.workingDir ? `Working directory: ${subagentTask.workingDir}.\n` : "";
        return [{ role: "user", content: `[Task from ${subagentTask.askedBy}]\n${where}${formatUserTextForModel(c)}` }];
      }
      if (m.source === "worker-message") {
        const metadata = workerMessageMetadata(c);
        // A note of what the user told a worker says so itself.
        if (metadata?.direction === "note") return [{ role: "user", content: formatUserTextForModel(c) }];
        const sender = metadata?.workerName || metadata?.workerId || "worker";
        return [{
          role: "user",
          content: `[Worker message from ${sender}]\n${formatUserTextForModel(c)}`
        }];
      }
      if ((c.attachments?.length ?? 0) > 0) {
        return [{ role: "user", content: textContentToUserParts(c, opts.includeImages, imagesOf(opts, m.id), m.threadId, opts.imageDataDir) }];
      }
      return [{ role: "user", content: relayLine(c) + formatUserTextForModel(c) }];
    }
    return [{ role: "user", content: "" }];
  }

  if (m.role === "assistant") {
    if (c.type !== "assistant") return [{ role: "assistant", content: "" }];
    return assistantMessagesForModel(c, opts);
  }

  if (m.role === "tool" && c.type === "tool_result") {
    return [{
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: c.toolCallId,
        toolName: c.toolName,
        output: toToolResultOutput(c, opts, m.id, m.threadId)
      }]
    }];
  }

  return [{ role: "user", content: "" }];
}

/** A model's step as the receiving model takes it back: the step's stored
 *  provider state when that model wrote it, else its text and tool calls
 *  (with a reasoning placeholder for a model that needs one). The agent's
 *  wakes and the memory dream both replay steps this way. */
export function assistantMessagesForModel(
  c: Pick<AssistantContent, "text" | "toolCalls" | "sdkAssistantMessages" | "writtenBy">,
  target: ReplayTarget
): ModelMessage[] {
  const sameModel = target.replayTo === undefined || c.writtenBy?.model === target.replayTo;
  if (target.includeProviderState !== false && sameModel && c.sdkAssistantMessages?.length) {
    const key = target.providerStateKey;
    return key ? c.sdkAssistantMessages.map((message) => withOpenAiStateUnder(message, key)) : c.sdkAssistantMessages;
  }
  const parts: NonNullable<Extract<ModelMessage, { role: "assistant" }>["content"]> extends infer Content
    ? Content extends unknown[] ? Content : never
    : never = [];
  if (c.text) parts.push({ type: "text", text: c.text });
  for (const tc of c.toolCalls ?? []) {
    parts.push({
      type: "tool-call",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      input: tc.args
    });
  }
  if (parts.length > 0 && target.reasoningPlaceholderFor !== undefined && c.writtenBy?.model !== target.reasoningPlaceholderFor) {
    parts.unshift({ type: "reasoning", text: " " });
  }
  return [{ role: "assistant", content: parts.length > 0 ? parts : "" }];
}

/** A stored step's parts with the item id and encrypted reasoning they keep
 *  under `openai` copied under `key`, on a part that has nothing there. */
function withOpenAiStateUnder(message: ModelMessage, key: string): ModelMessage {
  if (message.role !== "assistant" || typeof message.content === "string") return message;
  return {
    ...message,
    content: message.content.map((part) => {
      if (!("providerOptions" in part)) return part;
      const options = part.providerOptions;
      const stored = options?.openai;
      if (!options || !isRecord(stored) || options[key] !== undefined) return part;
      const state = Object.fromEntries(
        (["itemId", "reasoningEncryptedContent"] as const)
          .filter((field) => typeof stored[field] === "string")
          .map((field) => [field, stored[field] as string])
      );
      return Object.keys(state).length ? { ...part, providerOptions: { ...options, [key]: state } } : part;
    })
  };
}

type SendImage = (image: { id: string; data: string; blobId?: string; mediaType: string }) => { data: string; mediaType: string } | null;

/** The images of one message as sent: imageForModel, told which message. */
function imagesOf(opts: PrepareAiSdkMessageOptions, messageId: string): SendImage | undefined {
  const imageForModel = opts.imageForModel;
  return imageForModel ? (image) => imageForModel(image, messageId) : undefined;
}

function toToolResultOutput(
  content: Extract<AgentMessage["content"], { type: "tool_result" }>,
  opts: PrepareAiSdkMessageOptions,
  messageId: string,
  threadId: string
): ToolResultOutput {
  const base: ToolResultOutput = content.isError
    ? { type: "error-text", value: limitModelVisibleToolText(content.error ?? "error") }
    : isToolImageResultContent(content.result)
      ? toolImageResultToOutput(content.result, opts.includeToolResultImages ?? opts.includeImages, imagesOf(opts, messageId), threadId, opts.imageDataDir)
      : toSuccessToolResultOutput(content.result);
  const note = opts.toolResultNotes?.get(content.toolCallId);
  return note ? appendTextToToolOutput(base, note) : base;
}

/** An image a tool returned, as one model takes it: the picture (`fitted`
 *  in its place, when given), or, for a model that takes none, a line saying
 *  it was left out. The loops of the dream and a skill review send it so. */
export function toolImageOutputFor(
  result: ToolImageResultContent,
  takesImages: boolean,
  fitted: { data: string; mediaType: string } | null
): ToolResultOutput {
  return toolImageResultToOutput(result, takesImages, fitted ? () => fitted : undefined, "", null);
}

function toolImageResultToOutput(
  result: ToolImageResultContent,
  includeImages: boolean,
  imageForModel: SendImage | undefined,
  threadId: string,
  imageDataDir: string | null | undefined
): ToolResultOutput {
  if (!includeImages) {
    const notice = `[Image omitted because the current model path does not support image tool-result input: ${formatToolImageLabel(result)}]`;
    const trimmed = result.message.trim();
    const isFileViewLabel = trimmed === `Viewed image: ${result.image.displayPath}`;
    return {
      type: "text",
      value: trimmed && !isFileViewLabel ? `${result.message}\n${notice}` : notice
    };
  }
  const sent = sentImage(result.image, imageForModel, threadId, imageDataDir);
  if (!sent) {
    return {
      type: "text",
      value: `${result.message}\n[Image unavailable: ${formatToolImageLabel(result)}]`
    };
  }
  return {
    type: "content",
    value: [
      { type: "text", text: result.message },
      {
        type: "file",
        ...sent,
        filename: result.image.name
      }
    ]
  };
}

export function compactToolImageResultContent(result: ToolImageResultContent): ToolImageResultContent {
  return {
    type: result.type,
    message: result.message,
    image: {
      type: result.image.type,
      id: result.image.id,
      name: result.image.name,
      displayPath: result.image.displayPath,
      mediaType: result.image.mediaType,
      sizeBytes: result.image.sizeBytes,
      data: `[omitted ${result.image.sizeBytes} byte image]`
    }
  };
}

function formatToolImageLabel(result: ToolImageResultContent): string {
  return [result.image.displayPath || result.image.name, result.image.mediaType, `${result.image.sizeBytes} bytes`]
    .filter(Boolean)
    .join(" ");
}

function toSuccessToolResultOutput(value: unknown): ToolResultOutput {
  if (typeof value === "string") return { type: "text", value: limitModelVisibleToolText(value) };
  if (value === undefined) return { type: "text", value: "" };
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return { type: "text", value: "" };
  if (serialized.length > MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS) {
    return { type: "text", value: limitModelVisibleToolText(serialized) };
  }
  return { type: "json", value: JSON.parse(serialized) as JSONValue };
}

function limitModelVisibleToolText(value: string): string {
  return limitToolText(value, MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS).text;
}

/** An image's bytes as sent: the fitted copy when there is one, else inline
 *  data or externalized blob resolved from disk; null if the blob file is missing. */
function sentImage(
  image: { id: string; data: string; blobId?: string; mediaType: string },
  imageForModel: SendImage | undefined,
  threadId: string,
  imageDataDir: string | null | undefined
): { data: { type: "data"; data: string }; mediaType: string } | null {
  const fitted = imageForModel?.(image) ?? null;
  if (fitted) return { data: { type: "data", data: fitted.data }, mediaType: fitted.mediaType };
  const data = readImageBase64(threadId, image, imageDataDir);
  if (!data) return null;
  return { data: { type: "data", data }, mediaType: image.mediaType };
}

function textContentToUserParts(
  content: Extract<AgentMessage["content"], { type: "text" }>,
  includeImages: boolean,
  imageForModel?: SendImage,
  threadId = "",
  imageDataDir?: string | null
): NonNullable<Extract<ModelMessage, { role: "user" }>["content"]> extends infer Content
  ? Content extends unknown[] ? Content : never
  : never {
  const parts: NonNullable<Extract<ModelMessage, { role: "user" }>["content"]> extends infer Content
    ? Content extends unknown[] ? Content : never
    : never = [];
  const text = (relayLine(content) + formatUserTextForModel(content)).trim();
  if (text) parts.push({ type: "text", text });

  const attachments = content.attachments ?? [];
  if (!includeImages) {
    parts.push({
      type: "text",
      text: `[Image attachments omitted because the current model does not support image input: ${attachments.map(formatAttachmentLabel).join(", ")}]`
    });
    return parts;
  }

  for (const attachment of attachments) {
    if (attachment.type !== "image") continue;
    const sent = sentImage(attachment, imageForModel, threadId, imageDataDir);
    if (!sent) {
      parts.push({ type: "text", text: `[Image attachment unavailable: ${formatAttachmentLabel(attachment)}]` });
      continue;
    }
    parts.push({
      type: "file",
      ...sent,
      ...(attachment.name ? { filename: attachment.name } : {})
    });
  }
  return parts;
}

/** A message sent by picking a suggested answer names the question it
 *  answers: the pick's words alone ("Now", "Yes") do not say which of two
 *  open questions they are for. */
function answerLines(content: Extract<AgentMessage["content"], { type: "text" }>): string {
  return answersOf(content).map((answer) => {
    const shown = questionInOneLine(answer.question);
    return shown ? `[Answer to your question "${shown}"]\n` : "[Answer to your question]\n";
  }).join("");
}

/** A message that waited behind the asker's running turn landed after a
 *  question it was written before: the asker reads the user's words right
 *  after its question, and is told they are not the answer to it. */
function writtenBeforeLines(content: Extract<AgentMessage["content"], { type: "text" }>): string {
  return writtenBeforeOf(content).map((asked) => {
    const shown = questionInOneLine(asked.question);
    return shown ? `[Written before you asked "${shown}"; it does not answer that]\n` : "";
  }).join("");
}

/** A message quoting the personal agent's page names each item it points at,
 *  and the page it is on, before the user's words about it. */
function pageQuoteLines(content: Extract<AgentMessage["content"], { type: "text" }>): string {
  return pageQuotesOf(content).map((quote) => `[Quoting your page ${quote.path}: "${quote.text}"]\n`).join("");
}

function formatUserTextForModel(content: Extract<AgentMessage["content"], { type: "text" }>): string {
  const before = answerLines(content) + writtenBeforeLines(content) + mentionModelLines(mentionsOf(content));
  const quotes = pageQuoteLines(content);
  // Quotes alone: their lines, nothing after.
  const words = content.text ? before + quotes + content.text : before + quotes.replace(/\n$/, "");
  // A message that cleared a worker's questions: which, after its words.
  const cleared = questionsClearedOf(content);
  return cleared.length > 0 ? `${words}\n\n${renderQuestionsClearedNote(cleared)}` : words;
}

/**
 * Formats a stored `text` AgentMessage the same way the native LLM loop does
 * (preserving page quotes, resolved mentions, question answers, written-before
 * notes, cleared-question notes, relays, subagent task headers, and worker
 * message headers).
 */
export function formatTextMessageForModel(m: AgentMessage): string {
  const c = m.content;
  if (c.type !== "text") return "";
  const subagentTask = m.source === "subagent-task" ? subagentTaskOf(c) : null;
  if (subagentTask) {
    const where = subagentTask.workingDir ? `Working directory: ${subagentTask.workingDir}.\n` : "";
    return `[Task from ${subagentTask.askedBy}]\n${where}${formatUserTextForModel(c)}`;
  }
  if (m.source === "worker-message") {
    const metadata = workerMessageMetadata(c);
    if (metadata?.direction === "note") return formatUserTextForModel(c);
    const sender = metadata?.workerName || metadata?.workerId || "worker";
    return `[Worker message from ${sender}]\n${formatUserTextForModel(c)}`;
  }
  return relayLine(c) + formatUserTextForModel(c);
}

function formatAttachmentLabel(attachment: AgentMessageAttachment): string {
  const name = attachment.name?.trim();
  const size = Number.isFinite(attachment.sizeBytes) ? `${attachment.sizeBytes} bytes` : "unknown size";
  return [name || attachment.id, attachment.mediaType, size].filter(Boolean).join(" ");
}
