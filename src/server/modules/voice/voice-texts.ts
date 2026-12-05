import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import voiceFrontPromptPath from "./prompts/voice-front.md" with { type: "file" };
import voiceAssistantPromptPath from "./prompts/voice-assistant.md" with { type: "file" };
import voiceLanguageDirectivePromptPath from "./prompts/voice-language-directive.md" with { type: "file" };

export const HANDOFF_TOOL_NAME = "handoff_to_personal";
export const HANDOFF_TOOL_DESCRIPTION =
  "Hand a requested action, state change, or deeper task to the personal agent's main conversation. Returns immediately once queued or started.";
export const HANDOFF_REQUEST_PARAM_DESCRIPTION =
  "Self-contained instruction describing what the user wants the personal agent to do.";
export const HANDOFF_CONTEXT_PARAM_DESCRIPTION =
  "Relevant titles, ids, or facts already looked up during this call so the personal agent does not have to re-query.";

export function buildVoiceFrontPrompt(input: {
  name: string;
  language: string | null | undefined;
}): string {
  const lang = (input.language ?? "").trim();
  const languageDirective = lang && lang.toLowerCase() !== "auto" && lang.toLowerCase() !== "automatic"
    ? renderPromptFile(voiceLanguageDirectivePromptPath, { language: lang }).trim()
    : "";
  return renderPromptFile(voiceFrontPromptPath, { name: input.name, languageDirective }).trim();
}

export function buildVoiceAssistantPrompt(input: { name: string }): string {
  return renderPromptFile(voiceAssistantPromptPath, { name: input.name }).trim();
}

export function voiceHandoffMessage(input: { request: string; context?: string | null }): string {
  const request = input.request.trim();
  const context = (input.context ?? "").trim();
  const base = `[Voice call handoff] The user asked for this during an active voice call:\n\n${request}`;
  return context ? `${base}\n\nContext from the call:\n${context}` : base;
}

export function voiceCallSummaryRequest(): string {
  return (
    "The voice call has ended. Write a concise summary for the personal agent's main conversation, which has not seen the full call transcript.\n\n" +
    "Include only what matters for continuity:\n" +
    "- What the user asked about or decided\n" +
    "- What was handed off to the personal agent (if anything)\n" +
    "- Anything left open\n\n" +
    "Keep it brief (a few short bullet points), write in the user's language, with no greeting. The full transcript is saved in a file the personal agent can read if needed."
  );
}

export function formatVoiceDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}

export function voiceCallSummaryMessage(input: {
  summary: string;
  transcriptFile: string;
  durationLabel: string;
  handoffCount: number;
}): string {
  const handoffLabel = input.handoffCount === 0
    ? "no handoffs"
    : input.handoffCount === 1
      ? "1 handoff"
      : `${input.handoffCount} handoffs`;
  return (
    `[Voice call summary] (${input.durationLabel}, ${handoffLabel})\n\n` +
    `${input.summary.trim()}\n\n` +
    `Full transcript: ${input.transcriptFile}\n` +
    "[End of voice call summary]"
  );
}

export function voiceCallFallbackSummary(durationLabel: string): string {
  return `Voice call ended (${durationLabel}). See the full transcript file for details.`;
}

export function voicePauseAskUserNotice(question: string): string {
  return `The personal agent has a question waiting for you on screen: ${question.trim()}`;
}

export function voicePauseToolReviewNotice(): string {
  return "The personal agent paused a tool call for your review on screen.";
}
