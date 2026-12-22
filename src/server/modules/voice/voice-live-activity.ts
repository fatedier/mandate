import { isRecord } from "../../../shared/guards.js";
import type {
  VoiceDelegationPhase,
  VoiceLiveActivityDto,
  VoiceLiveActivityStepDto
} from "../../../shared/api/voice.js";
import { redactSecrets } from "../../platform/text/text.js";
import type { VoiceFrontDelegationProgressEvent } from "./voice-front.js";
import { HANDOFF_TOOL_NAME } from "./voice-texts.js";

const MAX_STEPS = 12;
const MAX_DETAIL_CHARS = 96;
const MAX_REASONING_CHARS = 240;
const MAX_RAW_REASONING_CHARS = 2_000;
const DEFAULT_REASONING_THROTTLE_MS = 180;

const TOOL_RUNNING_LABELS: Record<string, string> = {
  waiting_on_you: "Checking waiting items…",
  threads: "Checking threads…",
  task_board: "Checking task board…",
  calendar: "Checking calendar…",
  bookmarks: "Checking bookmarks…",
  canvas: "Reading canvas…",
  projects: "Checking projects…",
  workers: "Checking workers…",
  read_plan: "Reading plan…",
  schedules: "Checking schedules…",
  alarms: "Checking alarms…",
  chat_history: "Checking chat history…",
  memory: "Checking memory…",
  web_search: "Searching the web…",
  web_fetch: "Reading web page…",
  [HANDOFF_TOOL_NAME]: "Handing off to personal agent…"
};

export const VOICE_TOOL_DONE_LABELS: Record<string, string> = {
  waiting_on_you: "Checked waiting items",
  threads: "Checked threads",
  task_board: "Checked task board",
  calendar: "Checked calendar",
  bookmarks: "Checked bookmarks",
  canvas: "Read canvas",
  projects: "Checked projects",
  workers: "Checked workers",
  read_plan: "Read plan",
  schedules: "Checked schedules",
  alarms: "Checked alarms",
  chat_history: "Checked chat history",
  memory: "Checked memory",
  web_search: "Searched the web",
  web_fetch: "Read web page",
  [HANDOFF_TOOL_NAME]: "Handed off to personal agent"
};

export function voiceToolRunningLabel(toolName: string): string {
  return TOOL_RUNNING_LABELS[toolName] ?? `Checking ${toolName}…`;
}

export function voiceToolDoneLabel(toolName: string): string {
  return VOICE_TOOL_DONE_LABELS[toolName] ?? `Checked ${toolName}`;
}

function cleanSnippet(raw: string, maxChars: number): string {
  const collapsed = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Extracts a concise, safe one-line argument summary for a voice tool call. */
export function summarizeVoiceToolDetail(
  toolName: string,
  rawArgs: unknown
): string | undefined {
  let args: Record<string, unknown> | null = null;
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) args = parsed;
    } catch {
      return undefined;
    }
  } else if (isRecord(rawArgs)) {
    args = rawArgs;
  }
  if (!args) return undefined;

  if (toolName === HANDOFF_TOOL_NAME && typeof args.request === "string" && args.request.trim()) {
    return cleanSnippet(args.request, MAX_DETAIL_CHARS);
  }
  if (toolName === "web_search" && typeof args.query === "string" && args.query.trim()) {
    return cleanSnippet(`"${args.query.trim()}"`, MAX_DETAIL_CHARS);
  }
  if (toolName === "web_fetch" && typeof args.url === "string" && args.url.trim()) {
    try {
      const u = new URL(args.url.trim());
      return cleanSnippet(`${u.hostname}${u.pathname === "/" ? "" : u.pathname}`, MAX_DETAIL_CHARS);
    } catch {
      return cleanSnippet(args.url, MAX_DETAIL_CHARS);
    }
  }

  const preferredKeys = ["query", "action", "status", "title", "name", "project", "threadId", "path", "id"];
  const parts: string[] = [];
  for (const key of preferredKeys) {
    if (parts.length >= 2) break;
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      parts.push(`${key}=${val.trim()}`);
    } else if (typeof val === "number" || typeof val === "boolean") {
      parts.push(`${key}=${String(val)}`);
    }
  }
  if (parts.length === 0) return undefined;
  return cleanSnippet(parts.join(", "), MAX_DETAIL_CHARS);
}

/** Tracks live delegation steps for a single active voice call turn and emits
 *  throttled immutable snapshots over the voice WebSocket. */
export class VoiceLiveActivityTracker {
  private current: VoiceLiveActivityDto | null = null;
  private stepSeq = 0;
  private lastReasoningEmitMs = 0;
  private readonly rawReasoningByStep = new Map<string, string>();

  constructor(
    private readonly opts: {
      now: () => number;
      onEmit: (activity: VoiceLiveActivityDto | null) => void;
      reasoningThrottleMs?: number;
    }
  ) {}

  get snapshot(): VoiceLiveActivityDto | null {
    return this.current ? cloneActivity(this.current) : null;
  }

  latestStepIdForPhase(phase: VoiceDelegationPhase): string | undefined {
    if (!this.current) return undefined;
    return [...this.current.steps].reverse().find((step) => step.phase === phase)?.id;
  }

  start(input: { delegationId: string; mode: "client" | "responses"; model?: string }): void {
    const now = this.opts.now();
    this.stepSeq = 0;
    this.lastReasoningEmitMs = 0;
    this.rawReasoningByStep.clear();
    const step: VoiceLiveActivityStepDto = {
      id: this.nextStepId("thinking"),
      phase: "thinking",
      label: "Thinking…",
      status: "running",
      startedAtMs: now
    };
    this.current = {
      delegationId: input.delegationId,
      mode: input.mode,
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
      phase: "thinking",
      label: "Thinking…",
      active: true,
      startedAtMs: now,
      steps: [step]
    };
    this.emitNow();
  }

  clear(): void {
    if (!this.current) return;
    this.current = null;
    this.rawReasoningByStep.clear();
    this.opts.onEmit(null);
  }

  clearIfCompleted(): void {
    if (this.current && !this.current.active) {
      this.clear();
    }
  }

  applyServerProgress(event: VoiceFrontDelegationProgressEvent): void {
    if (!this.current || !this.current.active) return;
    if (event.delegationId && this.current.delegationId && event.delegationId !== this.current.delegationId) {
      return;
    }
    const now = this.opts.now();

    switch (event.kind) {
      case "response-started": {
        if (event.model?.trim() && !this.current.model) {
          this.current.model = event.model.trim();
        }
        const runningThinking = this.findRunningStep("thinking");
        if (!runningThinking) {
          this.pushStep({
            id: this.nextStepId("thinking"),
            phase: "thinking",
            label: "Thinking…",
            status: "running",
            startedAtMs: now
          });
        }
        this.setHeadline("thinking", "Thinking…");
        this.emitNow();
        break;
      }
      case "reasoning-delta": {
        const step = this.findRunningStep("thinking") ?? this.pushStep({
          id: this.nextStepId("thinking"),
          phase: "thinking",
          label: "Thinking…",
          status: "running",
          startedAtMs: now
        });
        if (event.delta) {
          const prevRaw = this.rawReasoningByStep.get(step.id) ?? "";
          const nextRaw = prevRaw.length < MAX_RAW_REASONING_CHARS
            ? (prevRaw + event.delta).slice(0, MAX_RAW_REASONING_CHARS)
            : prevRaw;
          this.rawReasoningByStep.set(step.id, nextRaw);
          step.reasoning = cleanSnippet(nextRaw, MAX_REASONING_CHARS);
          this.setHeadline("thinking", "Thinking…", cleanSnippet(step.reasoning, MAX_DETAIL_CHARS));
          const throttle = this.opts.reasoningThrottleMs ?? DEFAULT_REASONING_THROTTLE_MS;
          if (now - this.lastReasoningEmitMs >= throttle) {
            this.lastReasoningEmitMs = now;
            this.emitNow();
          }
        }
        break;
      }
      case "reasoning-done": {
        const step = this.findRunningStep("thinking");
        if (step) {
          if (event.text?.trim()) {
            this.rawReasoningByStep.set(step.id, event.text.slice(0, MAX_RAW_REASONING_CHARS));
            step.reasoning = cleanSnippet(event.text, MAX_REASONING_CHARS);
          }
          step.label = "Thought through request";
          step.status = "done";
          step.finishedAtMs = now;
          this.emitNow();
        }
        break;
      }
      case "web-search-started": {
        this.finishRunningThinking(now);
        const stepId = event.itemId ? `ws:${event.itemId}` : undefined;
        let step = stepId ? this.current.steps.find((s) => s.id === stepId) : this.findRunningStep("web-search");
        const detail = event.query?.trim() ? cleanSnippet(`"${event.query.trim()}"`, MAX_DETAIL_CHARS) : undefined;
        if (step) {
          if (detail) step.detail = detail;
          step.status = "running";
        } else {
          step = this.pushStep({
            id: stepId ?? this.nextStepId("web-search"),
            phase: "web-search",
            label: "Searching the web…",
            ...(detail ? { detail } : {}),
            status: "running",
            startedAtMs: now
          });
        }
        this.setHeadline("web-search", "Searching the web…", step.detail);
        this.emitNow();
        break;
      }
      case "web-search-done": {
        const stepId = event.itemId ? `ws:${event.itemId}` : undefined;
        const step = (stepId ? this.current.steps.find((s) => s.id === stepId) : undefined)
          ?? this.findRunningStep("web-search");
        const detail = event.query?.trim() ? cleanSnippet(`"${event.query.trim()}"`, MAX_DETAIL_CHARS) : undefined;
        if (step) {
          if (detail) step.detail = detail;
          step.label = "Searched the web";
          step.status = "done";
          step.finishedAtMs = now;
          this.emitNow();
        }
        break;
      }
      case "function-call-started": {
        this.finishRunningThinking(now);
        const isHandoff = event.name === HANDOFF_TOOL_NAME;
        const phase: VoiceDelegationPhase = isHandoff ? "handoff" : "tool";
        const label = voiceToolRunningLabel(event.name);
        const stepId = event.callId ? `call:${event.callId}` : event.itemId ? `item:${event.itemId}` : this.nextStepId(phase);
        if (!this.current.steps.some((s) => s.id === stepId)) {
          this.pushStep({
            id: stepId,
            phase,
            label,
            status: "running",
            startedAtMs: now
          });
        }
        this.setHeadline(phase, label);
        this.emitNow();
        break;
      }
      case "responding": {
        if (this.current.phase === "responding") return;
        this.finishRunningThinking(now);
        this.setHeadline("responding", "Preparing reply…");
        this.emitNow();
        break;
      }
    }
  }

  noteToolStart(input: {
    toolName: string;
    callId?: string;
    args?: unknown;
  }): string {
    if (!this.current || !this.current.active) return "";
    const now = this.opts.now();
    this.finishRunningThinking(now);
    const isHandoff = input.toolName === HANDOFF_TOOL_NAME;
    const phase: VoiceDelegationPhase = isHandoff ? "handoff" : "tool";
    const label = voiceToolRunningLabel(input.toolName);
    const detail = summarizeVoiceToolDetail(input.toolName, input.args);

    const existingId = input.callId ? `call:${input.callId}` : undefined;
    let step = existingId ? this.current.steps.find((s) => s.id === existingId) : undefined;
    if (!step) {
      // Only reuse a preview step whose call identity was unknown (`item:*`),
      // never stealing another call's explicit `call:*` preview after pruning.
      step = this.current.steps.find(
        (s) =>
          s.status === "running" &&
          s.phase === phase &&
          s.label === label &&
          !s.detail &&
          !s.id.startsWith("call:")
      );
      if (step && existingId) {
        step.id = existingId;
      }
    }
    if (step) {
      if (detail) step.detail = detail;
      step.status = "running";
    } else {
      step = this.pushStep({
        id: existingId ?? this.nextStepId(phase),
        phase,
        label,
        ...(detail ? { detail } : {}),
        status: "running",
        startedAtMs: now
      });
    }
    this.setHeadline(phase, label, step.detail);
    this.emitNow();
    return step.id;
  }

  noteToolEnd(input: {
    stepId?: string;
    toolName: string;
    callId?: string;
    ok: boolean;
  }): void {
    if (!this.current || !this.current.active) return;
    const now = this.opts.now();
    const byId = input.stepId
      ? this.current.steps.find((s) => s.id === input.stepId)
      : input.callId
        ? this.current.steps.find((s) => s.id === `call:${input.callId}`)
        : undefined;
    const phase: VoiceDelegationPhase = input.toolName === HANDOFF_TOOL_NAME ? "handoff" : "tool";
    const step = byId ?? [...this.current.steps].reverse().find((s) => s.status === "running" && s.phase === phase);
    if (step) {
      const doneLabel = voiceToolDoneLabel(input.toolName);
      step.label = input.ok ? doneLabel : `${doneLabel} (failed)`;
      step.status = input.ok ? "done" : "error";
      step.finishedAtMs = now;
    }
    this.setHeadline("thinking", "Thinking…");
    this.emitNow();
  }

  noteContinuation(): void {
    if (!this.current || !this.current.active) return;
    const now = this.opts.now();
    if (!this.findRunningStep("thinking")) {
      this.pushStep({
        id: this.nextStepId("thinking"),
        phase: "thinking",
        label: "Thinking…",
        status: "running",
        startedAtMs: now
      });
    }
    this.setHeadline("thinking", "Thinking…");
    this.emitNow();
  }

  complete(ok = true): void {
    if (!this.current || !this.current.active) return;
    const now = this.opts.now();
    for (const step of this.current.steps) {
      if (step.status === "running") {
        step.status = ok ? "done" : "error";
        step.finishedAtMs = now;
        if (step.phase === "thinking" && step.label === "Thinking…") {
          step.label = ok ? "Thought through request" : "Delegation failed";
        }
      }
    }
    this.current.active = false;
    this.current.failed = !ok;
    this.current.finishedAtMs = now;
    this.current.phase = "responding";
    this.current.label = ok ? "Completed" : "Failed";
    this.current.detail = undefined;
    this.emitNow();
  }

  private finishRunningThinking(now: number): void {
    if (!this.current) return;
    for (const step of this.current.steps) {
      if (step.phase === "thinking" && step.status === "running") {
        step.label = "Thought through request";
        step.status = "done";
        step.finishedAtMs = now;
      }
    }
  }

  private findRunningStep(phase: VoiceDelegationPhase): VoiceLiveActivityStepDto | undefined {
    if (!this.current) return undefined;
    return [...this.current.steps].reverse().find((s) => s.phase === phase && s.status === "running");
  }

  private pushStep(step: VoiceLiveActivityStepDto): VoiceLiveActivityStepDto {
    if (!this.current) return step;
    this.current.steps.push(step);
    if (this.current.steps.length > MAX_STEPS) {
      this.current.steps.splice(0, this.current.steps.length - MAX_STEPS);
    }
    return step;
  }

  private setHeadline(phase: VoiceDelegationPhase, label: string, detail?: string): void {
    if (!this.current) return;
    this.current.phase = phase;
    this.current.label = label;
    this.current.detail = detail;
  }

  private nextStepId(prefix: string): string {
    this.stepSeq += 1;
    return `${prefix}:${this.stepSeq}`;
  }

  private emitNow(): void {
    this.opts.onEmit(this.current ? cloneActivity(this.current) : null);
  }
}

function cloneActivity(a: VoiceLiveActivityDto): VoiceLiveActivityDto {
  return {
    ...a,
    steps: a.steps.map((s) => ({ ...s }))
  };
}
