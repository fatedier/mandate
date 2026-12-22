import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelPauses } from "../llm/model-pauses.js";
import type { AgentMessage } from "./agent-store.js";
import type { AgentStore } from "./agent-store.js";
import { callTextModelForProvider } from "../llm/text-model.js";
import { reasoningForAiSdk } from "../llm/reasoning.js";
import { llmAttemptMetadata, runLlmCandidates, type LlmAttempt } from "../llm/run-candidates.js";
import { readJsonAnswer } from "../manager-checks/answer.js";
import { decisionQuestion, judgementModelRef, requestDecisions, type JudgementCandidate } from "../manager-checks/judge.js";
import type { DecisionScreenCalibrationStore, ResolvedScreenThreshold } from "../manager-checks/screen-calibration.js";
import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import { resolveDataDir, worktreesRoot } from "../../platform/fs/data-dir.js";
import { resourcesRoot } from "../../platform/fs/resources.js";
import { logError } from "../../platform/logger.js";
import { formatDurationShort } from "../../../shared/duration-short.js";
import { isToolImageResultContent } from "../../../shared/agent-message-types.js";
import screenPromptPath from "./prompts/monitor-check-screen.md" with { type: "file" };
import secondLookPromptPath from "./prompts/monitor-check-second-look.md" with { type: "file" };

/**
 * Advisory two-stage check for a newly registered command monitor.
 *
 * Stage 1 (`screen`) runs after the monitor's first probe using the existing
 * Decisions route (decision model fast-path, or direct chat review if a chat
 * model answers first). When a decision model flags the monitor as suspicious,
 * Stage 2 (`secondLook`) asks a chat model to confirm and write a concrete
 * 1-2 sentence warning returned next to the registration result.
 *
 * Strictly fail-open and non-blocking: errors, timeouts, or unconfigured
 * routes never refuse or delay a monitor beyond its bounded budget.
 */

export const MONITOR_CHECK_PURPOSE = "monitor_check";
/** Decision-model probability of "suspicious" from which Stage 2 runs. */
export const MONITOR_CHECK_SCREEN_THRESHOLD = 0.4;
/** Decision-model probability from which a candidate local script is attached. */
export const MONITOR_CHECK_SCRIPT_THRESHOLD = 0.6;
export const MONITOR_CHECK_SCRIPT_TIMEOUT_MS = 5_000;
export const MONITOR_CHECK_SCREEN_TIMEOUT_MS = 5_000;
/** Long enough for a reasoning chat model's second look: measured p90 ~7s with
 *  a long tail past 12s, the previous budget, which cut a third of them off. */
export const MONITOR_CHECK_TOTAL_TIMEOUT_MS = 30_000;
/** A fallback model is not started with less than this left: it would
 *  only time out at once and leave an empty failed call in Activity. */
export const MONITOR_CHECK_MIN_FALLBACK_MS = 5_000;

const RECENT_MESSAGES_MAX = 10;
const RECENT_CONTEXT_BUDGET_CHARS = 6_000;
const MESSAGE_CLIP_CHARS = 1_500;
const TOOL_ARGS_CLIP_CHARS = 400;
const PROBE_OUTPUT_CLIP_CHARS = 2_000;
const WARNING_MAX_CHARS = 1_000;
const MAX_SCRIPT_CANDIDATES = 6;
const MAX_REFERENCED_SCRIPTS = 2;
const SCRIPT_CLIP_CHARS = 4_000;
const REFERENCED_SCRIPTS_BUDGET_CHARS = 6_000;
const SCRIPT_MAX_READ_BYTES = 16_384;

const SCRIPT_EXTENSIONS = new Set([".py", ".sh", ".bash", ".zsh", ".js", ".mjs", ".cjs", ".ts", ".mts", ".rb", ".pl"]);
const SENSITIVE_BASENAME_RE = /(^\.env\b|secret|token|credential|password|private|id_rsa|id_ed25519)/i;

export interface CommandMonitorReviewInput {
  threadId: string;
  monitorId: string;
  command: string;
  /** Working directory the monitor command runs in, used to resolve relative script paths. */
  cwd?: string;
  description: string | null;
  note: string;
  wakeWhen: "changed" | "succeeds";
  everyMs: number;
  timeoutMs: number;
  firstRun: {
    exitCode: number | null;
    output: string;
    stderr: string;
  };
}

export interface CommandMonitorReviewDeps {
  agentStore: Pick<AgentStore, "getActiveMessages">;
  models: () => { screen: readonly JudgementCandidate[]; secondLook: readonly JudgementCandidate[] };
  modelPauses?: ModelPauses;
  calibration?: DecisionScreenCalibrationStore;
  /** Optional random source for shadow-audit sampling (tests). */
  shadowAuditRandom?: () => number;
  screenThreshold?: number;
  screenTimeoutMs?: number;
  totalTimeoutMs?: number;
  minFallbackMs?: number;
}

class UnreadableAnswerError extends Error {
  constructor(readonly result: unknown) {
    super("monitor check got no readable answer");
    this.name = "UnreadableAnswerError";
  }
}

/** Thrown instead of starting a fallback model with too little time left;
 *  ends the review quietly and is never recorded as a call. */
class BudgetSpentError extends Error {
  constructor() {
    super("monitor check budget spent before fallback");
    this.name = "BudgetSpentError";
  }
}

function failureDecision(failure: { error: unknown }): "throw" | "fallback" {
  return failure.error instanceof BudgetSpentError ? "throw" : "fallback";
}

/** Runs `ask` unless it is a fallback or retry with less than `minMs` left. */
function withinBudget<T>(at: LlmAttempt, deadline: number, minMs: number, ask: () => Promise<T>): Promise<T> {
  const isFallback = at.candidateIndex > 0 || at.attempt > 1;
  if (isFallback && deadline - Date.now() < minMs) return Promise.reject(new BudgetSpentError());
  return ask();
}

type StageOneOutcome =
  | {
      kind: "screened";
      flagged: boolean;
      modelId: string;
      probability: number;
      resolved: ResolvedScreenThreshold;
    }
  | { kind: "final"; warning: string | null };

function calibrationModelKey(candidate: Extract<JudgementCandidate, { kind: "decision" }>): string {
  return judgementModelRef(candidate) ?? candidate.model;
}

function resolveMonitorThreshold(
  candidate: Extract<JudgementCandidate, { kind: "decision" }>,
  hasSecondLook: boolean,
  deps: Pick<CommandMonitorReviewDeps, "calibration" | "screenThreshold">
): ResolvedScreenThreshold {
  if (deps.screenThreshold !== undefined) {
    return {
      threshold: deps.screenThreshold,
      source: "manual",
      samples: 0,
      manualOverride: true,
      generation: 0
    };
  }
  if (deps.calibration) {
    return deps.calibration.resolveThreshold(calibrationModelKey(candidate), "monitor_check", {
      hasSecondLook
    });
  }
  return {
    threshold: MONITOR_CHECK_SCREEN_THRESHOLD,
    source: "default",
    samples: 0,
    manualOverride: false,
    generation: 0
  };
}

/** Reviews a registered command monitor against recent thread context and its
 *  first-run probe. Returns an advisory warning string, or null when the
 *  monitor looks sound or no review could run. */
export async function reviewCommandMonitor(
  input: CommandMonitorReviewInput,
  deps: CommandMonitorReviewDeps
): Promise<string | null> {
  const { screen, secondLook } = deps.models();
  if (screen.length === 0) return null;

  const chatChain = secondLook.filter((candidate): candidate is Extract<JudgementCandidate, { kind: "chat" }> => candidate.kind === "chat");
  const minFallbackMs = deps.minFallbackMs ?? MONITOR_CHECK_MIN_FALLBACK_MS;
  const startedAt = Date.now();
  const screenBudgetMs = deps.screenTimeoutMs ?? MONITOR_CHECK_SCREEN_TIMEOUT_MS;
  const totalBudgetMs = deps.totalTimeoutMs ?? MONITOR_CHECK_TOTAL_TIMEOUT_MS;
  const totalDeadline = startedAt + totalBudgetMs;

  // Skip paused decision models for this optional stage so a failing provider
  // in cooldown never delays a healthy chat fallback in `runScreen`.
  const decisionChain = screen.filter(
    (candidate): candidate is Extract<JudgementCandidate, { kind: "decision" }> => {
      if (candidate.kind !== "decision") return false;
      const ref = judgementModelRef(candidate);
      return !(deps.modelPauses && ref && deps.modelPauses.blockedUntil(ref) !== null);
    }
  );
  let scripts: ReferencedScript[] = [];
  if (decisionChain.length > 0 && Date.now() < totalDeadline) {
    const selectDeadline = Math.min(totalDeadline, startedAt + Math.min(MONITOR_CHECK_SCRIPT_TIMEOUT_MS, screenBudgetMs));
    try {
      scripts = await selectReferencedScripts(input, decisionChain, selectDeadline, minFallbackMs, deps.modelPauses);
    } catch (err) {
      if (!(err instanceof BudgetSpentError)) logError(`monitor check script select for ${input.monitorId} (${input.threadId})`, err);
    }
  }
  if (Date.now() >= totalDeadline) return null;

  let state: string;
  try {
    state = buildMonitorReviewState(input, deps.agentStore.getActiveMessages(input.threadId), scripts);
  } catch (err) {
    logError(`monitor check context for ${input.monitorId} (${input.threadId})`, err);
    return null;
  }

  const screenDeadline = Math.min(totalDeadline, Date.now() + screenBudgetMs);
  let stageOne: StageOneOutcome;
  try {
    stageOne = await runScreen(
      input,
      state,
      screen,
      (candidate) => resolveMonitorThreshold(candidate, chatChain.length > 0, deps),
      screenDeadline,
      totalDeadline,
      minFallbackMs,
      deps.modelPauses
    );
  } catch (err) {
    if (!(err instanceof BudgetSpentError)) logError(`monitor check screen for ${input.monitorId} (${input.threadId})`, err);
    return null;
  }

  if (stageOne.kind === "final") return stageOne.warning;
  if (!stageOne.flagged) {
    if (deps.calibration && chatChain.length > 0) {
      const shadow = deps.calibration.tryStartShadowAudit(
        stageOne.modelId,
        "monitor_check",
        stageOne.probability,
        stageOne.resolved,
        deps.shadowAuditRandom
      );
      if (shadow) {
        const calibration = deps.calibration;
        const shadowDeadline = Date.now() + totalBudgetMs;
        void runSecondLook(
          input,
          state,
          chatChain,
          shadowDeadline,
          minFallbackMs,
          deps.modelPauses,
          "shadow_audit",
          shadow.controller.signal
        ).then((warning) => {
          if (shadow.controller.signal.aborted) return;
          calibration.recordObservation({
            modelId: stageOne.modelId,
            task: "monitor_check",
            probability: stageOne.probability,
            positive: warning !== null,
            source: "shadow",
            weight: shadow.weight,
            expectedGeneration: stageOne.resolved.generation
          });
        }).catch(() => {
          // Background shadow audit is strictly best-effort and non-blocking.
        }).finally(() => {
          calibration.releaseShadowSlot("monitor_check", shadow.controller);
        });
      }
    }
    return null;
  }

  if (chatChain.length === 0 || Date.now() >= totalDeadline) return null;

  try {
    const warning = await runSecondLook(input, state, chatChain, totalDeadline, minFallbackMs, deps.modelPauses);
    deps.calibration?.recordObservation({
      modelId: stageOne.modelId,
      task: "monitor_check",
      probability: stageOne.probability,
      positive: warning !== null,
      source: "escalated",
      weight: 1,
      expectedGeneration: stageOne.resolved.generation
    });
    return warning;
  } catch (err) {
    if (!(err instanceof BudgetSpentError)) logError(`monitor check second look for ${input.monitorId} (${input.threadId})`, err);
    return null;
  }
}

async function runScreen(
  input: CommandMonitorReviewInput,
  state: string,
  candidates: readonly JudgementCandidate[],
  resolveThreshold: (candidate: Extract<JudgementCandidate, { kind: "decision" }>) => ResolvedScreenThreshold,
  screenDeadline: number,
  totalDeadline: number,
  minFallbackMs: number,
  pauses?: ModelPauses
): Promise<StageOneOutcome> {
  const screenPrompt = renderPromptFile(screenPromptPath);
  const secondLookPrompt = renderPromptFile(secondLookPromptPath);
  return runLlmCandidates({
    candidates,
    ...(pauses ? { pauses: { record: pauses, modelOf: judgementModelRef, readOnly: true } } : {}),
    onFailure: failureDecision,
    attempt: (candidate, at): Promise<StageOneOutcome> => {
      if (candidate.kind === "decision") {
        return withinBudget(at, screenDeadline, minFallbackMs, () =>
          askDecisionScreen(candidate, at, input, state, screenPrompt, resolveThreshold(candidate), screenDeadline));
      }
      return withinBudget(at, totalDeadline, minFallbackMs, () =>
        askChatSecondLook(candidate, at, input, state, secondLookPrompt, totalDeadline, "second_look"))
        .then((warning): StageOneOutcome => ({ kind: "final", warning }));
    }
  });
}

async function runSecondLook(
  input: CommandMonitorReviewInput,
  state: string,
  candidates: readonly Extract<JudgementCandidate, { kind: "chat" }>[],
  deadline: number,
  minFallbackMs: number,
  pauses?: ModelPauses,
  stage: "second_look" | "shadow_audit" = "second_look",
  signal?: AbortSignal
): Promise<string | null> {
  const prompt = renderPromptFile(secondLookPromptPath);
  return runLlmCandidates({
    candidates,
    ...(signal ? { signal } : {}),
    ...(pauses ? { pauses: { record: pauses, modelOf: judgementModelRef, readOnly: true } } : {}),
    onFailure: failureDecision,
    attempt: (candidate, at) =>
      withinBudget(at, deadline, minFallbackMs, () => askChatSecondLook(candidate, at, input, state, prompt, deadline, stage, signal))
  });
}

async function askDecisionScreen(
  candidate: Extract<JudgementCandidate, { kind: "decision" }>,
  at: LlmAttempt,
  input: CommandMonitorReviewInput,
  state: string,
  prompt: string,
  resolved: ResolvedScreenThreshold,
  deadline: number
): Promise<StageOneOutcome> {
  const question = decisionQuestion(prompt, ["yes", "no"]);
  return recorded(candidate, at, input, "screen", deadline, async () => {
    const { probabilities, result } = await requestDecisions(candidate, state, { suspicious: question }, remaining(deadline));
    const answered = probabilities.suspicious?.yes;
    if (typeof answered !== "number" || !Number.isFinite(answered) || answered < 0 || answered > 1) {
      throw new UnreadableAnswerError(result);
    }
    const flagged = answered >= resolved.threshold;
    return {
      value: { kind: "screened", flagged, modelId: calibrationModelKey(candidate), probability: answered, resolved },
      result,
      metadata: {
        probability: answered,
        threshold: resolved.threshold,
        thresholdSource: resolved.source,
        verdict: flagged ? "flagged" : "passed"
      }
    };
  });
}

async function askChatSecondLook(
  candidate: Extract<JudgementCandidate, { kind: "chat" }>,
  at: LlmAttempt,
  input: CommandMonitorReviewInput,
  state: string,
  system: string,
  deadline: number,
  stage: "second_look" | "shadow_audit" = "second_look",
  signal?: AbortSignal
): Promise<string | null> {
  return recorded(candidate, at, input, stage, deadline, async () => {
    const result = await callTextModelForProvider(candidate.provider, {
      model: candidate.model,
      system,
      messages: [{ role: "user", content: state }],
      reasoning: reasoningForAiSdk(candidate.reasoningEffort, candidate.supportsReasoning),
      maxRetries: 0,
      timeout: { totalMs: remaining(deadline) },
      ...(signal ? { abortSignal: signal } : {})
    }, candidate.supportsReasoning);
    const answer = readJsonAnswer(result.text);
    const reason = typeof answer?.reason === "string" ? answer.reason.trim().slice(0, WARNING_MAX_CHARS) : "";
    if (typeof answer?.warn !== "boolean" || (answer.warn && !reason)) {
      throw new UnreadableAnswerError(result);
    }
    const recordedVerdict = stage === "shadow_audit"
      ? (answer.warn ? "shadow_warned" : "shadow_passed")
      : (answer.warn ? "warned" : "passed");
    return {
      value: answer.warn ? reason : null,
      result,
      metadata: { verdict: recordedVerdict }
    };
  });
}

async function recorded<T>(
  candidate: JudgementCandidate,
  at: LlmAttempt,
  input: CommandMonitorReviewInput,
  stage: "script_select" | "screen" | "second_look" | "shadow_audit",
  deadline: number,
  ask: () => Promise<{ value: T; result: unknown; metadata: Record<string, unknown> }>
): Promise<T> {
  const metadata = {
    kind: candidate.kind,
    stage,
    monitorId: input.monitorId,
    ...llmAttemptMetadata(at, { kind: candidate.kind, model: candidate.kind === "decision" ? candidate.model : undefined })
  };
  const startedAt = Date.now();
  const callId = candidate.recorder.startCall({
    purpose: MONITOR_CHECK_PURPOSE,
    scopeType: "agent_thread",
    scopeId: input.threadId,
    metadata
  });
  try {
    const { value, result, metadata: answered } = await beforeDeadline(ask(), deadline);
    candidate.recorder.finishCall(callId, {
      status: "succeeded",
      result,
      metadata: { ...metadata, ...answered },
      latencyMs: Date.now() - startedAt
    });
    return value;
  } catch (err) {
    candidate.recorder.finishCall(callId, {
      status: "failed",
      error: err,
      ...(err instanceof UnreadableAnswerError ? { result: err.result } : {}),
      latencyMs: Date.now() - startedAt
    });
    throw err;
  }
}

/** Builds the review input state from recent thread messages, the monitor's
 *  configuration, its first-run probe result, and any local scripts selected
 *  for attachment. */
export function buildMonitorReviewState(
  input: CommandMonitorReviewInput,
  activeMessages: readonly AgentMessage[],
  scripts: readonly ReferencedScript[] = []
): string {
  const recentLines = formatRecentMessages(activeMessages, input.command);
  const outputText = input.firstRun.output === "" ? "(empty)" : clip(input.firstRun.output, PROBE_OUTPUT_CLIP_CHARS);
  const stderrText = input.firstRun.stderr ? clip(input.firstRun.stderr, PROBE_OUTPUT_CLIP_CHARS) : "";
  const scriptLines = scripts.length > 0
    ? [
        "",
        "## Referenced script",
        ...scripts.flatMap((script) => {
          const fence = codeFenceFor(script.content);
          return [`### ${script.displayPath}`, fence, script.content, fence];
        })
      ]
    : [];
  return [
    "## Recent context",
    recentLines.length > 0 ? recentLines.join("\n") : "(none)",
    "",
    "## Registered command monitor",
    `- description: ${input.description || "(none)"}`,
    `- wakeWhen: ${input.wakeWhen}`,
    `- every: ${formatDurationShort(input.everyMs)}`,
    `- timeout: ${formatDurationShort(input.timeoutMs)}`,
    `- note: ${input.note}`,
    `- command: ${input.command}`,
    "",
    "## First-run probe result",
    `- exitCode: ${input.firstRun.exitCode ?? "(none)"}`,
    `- output: ${outputText}`,
    ...(stderrText ? [`- stderr: ${stderrText}`] : []),
    ...scriptLines
  ].join("\n");
}

export interface ReferencedScript {
  displayPath: string;
  content: string;
}

export interface ScriptCandidate {
  key: string;
  promptPath: string;
  displayPath: string;
  realPath: string;
  content: string;
}

/** Best-effort candidate collector for local scripts mentioned in a monitor
 *  command (absolute, `~/…`, or relative to the initial `cwd`).
 *
 *  Deliberate scope boundary: we do not emulate shell directory changes (`cd`,
 *  `--cwd`, `-C`) or control flow. Script attachment is an optional fail-open
 *  enhancement—omitting rare directory-changing invocations simply falls back
 *  to reviewing the command alone, while false-positive candidates (e.g. files
 *  in `cwd` shadowed by `cd`, heredoc text, redirection targets, or `grep`
 *  arguments) are filtered out by the decision model in `selectReferencedScripts`. */
export function collectScriptCandidates(command: string, cwd?: string): ScriptCandidate[] {
  const normalized = command.replace(/\\\r?\n/g, "");
  const trimmedCwd = cwd ? (cwd === path.sep ? "" : cwd.replace(new RegExp(`${path.sep === "\\" ? "\\\\" : path.sep}+$`), "")) : null;
  const candidates: ScriptCandidate[] = [];
  const seenRealPaths = new Set<string>();

  for (const chunk of extractRoughPathChunks(normalized)) {
    if (candidates.length >= MAX_SCRIPT_CANDIDATES) break;
    if (!chunk || chunk.includes("\0") || chunk.includes("$") || looksLikeUrl(chunk)) continue;
    if (!hasScriptExtension(chunk)) continue;
    // Expand `~/` without lexical `path.join` normalization so `~/link/../probe.py`
    // keeps its OS symlink + `..` traversal intact for `realpathSync.native`.
    const expanded = chunk.startsWith("~/")
      ? `${os.homedir().replace(new RegExp(`${path.sep === "\\" ? "\\\\" : path.sep}+$`), "")}${path.sep}${chunk.slice(2)}`
      : chunk;
    const isAbs = path.isAbsolute(expanded);
    if (!isAbs && trimmedCwd === null) continue;
    const fsTarget = isAbs ? expanded : `${trimmedCwd}${path.sep}${expanded}`;

    let realPath: string;
    try {
      // Native realpath(3) matches OS symlink + `..` resolution at runtime.
      realPath = fs.realpathSync.native(fsTarget);
    } catch {
      continue;
    }
    if (seenRealPaths.has(realPath)) continue;
    if (SENSITIVE_BASENAME_RE.test(path.basename(fsTarget)) || isSensitivePath(realPath)) continue;
    if (!hasScriptExtension(realPath)) continue;
    const content = readBoundedUtf8File(realPath, SCRIPT_CLIP_CHARS);
    if (!content) continue;

    seenRealPaths.add(realPath);
    const promptPath = isAbs ? chunk : `${trimmedCwd}${path.sep}${expanded.replace(/^\.[\\/]/, "")}`;
    candidates.push({
      key: `c${candidates.length}`,
      promptPath,
      displayPath: chunk,
      realPath,
      content
    });
  }
  return candidates;
}

/** Uses a single multi-question Decisions API call to pick which existing
 *  candidate files are actually executed as scripts, avoiding fragile static
 *  shell-flag/heredoc parsing. Only runs when a decision model is configured
 *  and at least one candidate exists on disk (no extra latency for plain
 *  non-script monitors or chat-only routes). */
async function selectReferencedScripts(
  input: CommandMonitorReviewInput,
  decisionCandidates: readonly Extract<JudgementCandidate, { kind: "decision" }>[],
  deadline: number,
  minFallbackMs: number,
  pauses?: ModelPauses
): Promise<ReferencedScript[]> {
  const candidates = collectScriptCandidates(input.command, input.cwd);
  if (candidates.length === 0) return [];

  const { state, questions } = buildScriptSelectPrompt(input.command, input.cwd, candidates);
  const scores = await runLlmCandidates({
    candidates: decisionCandidates,
    ...(pauses ? { pauses: { record: pauses, modelOf: judgementModelRef, readOnly: true } } : {}),
    onFailure: failureDecision,
    attempt: (candidate, at) =>
      withinBudget(at, deadline, minFallbackMs, () =>
        askDecisionScriptSelect(candidate, at, input, state, questions, candidates, deadline))
  });

  const scored = candidates
    .map((candidate, index) => ({ candidate, index, score: scores[candidate.key] ?? 0 }))
    .filter((entry) => entry.score >= MONITOR_CHECK_SCRIPT_THRESHOLD)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));

  const selected: ReferencedScript[] = [];
  let remainingBudget = REFERENCED_SCRIPTS_BUDGET_CHARS;

  for (const { candidate } of scored) {
    if (selected.length >= MAX_REFERENCED_SCRIPTS || remainingBudget <= 0) break;
    const content = clipScriptContent(candidate.content, remainingBudget);
    if (!content) continue;
    remainingBudget -= content.length;
    selected.push({ displayPath: candidate.displayPath, content });
  }
  return selected;
}

function buildScriptSelectPrompt(
  command: string,
  cwd: string | undefined,
  candidates: readonly ScriptCandidate[]
): { state: string; questions: Record<string, ReturnType<typeof decisionQuestion>> } {
  const fence = codeFenceFor(command);
  const lines = [
    "## Shell command",
    `${fence}sh`,
    command,
    fence,
    "",
    "## Initial working directory",
    cwd || "(unknown)",
    "",
    "## Candidate script files"
  ];

  const questions: Record<string, ReturnType<typeof decisionQuestion>> = {};
  for (const cand of candidates) {
    lines.push(`- [${cand.key}] ${cand.promptPath}`);
    questions[cand.key] = {
      type: "choice",
      instructions:
        `Read the shell command and initial working directory. ` +
        `Does running this shell command actually execute the local file \`${cand.promptPath}\` as a script ` +
        `(not merely print, cat, test, grep, pgrep, or mention it as text/data)?`,
      criteria: {
        yes: `The shell actually runs \`${cand.promptPath}\` as executable code (directly or via python/bash/sh/zsh/node/bun/ruby/etc.).`,
        no:
          `\`${cand.promptPath}\` is NOT executed by the shell: e.g. it only appears inside a heredoc (\`cat <<EOF ... EOF\` merely prints text), ` +
          `inside \`-c\`/\`--eval\` string data, as a pattern to \`pgrep\`/\`grep\`/\`ps\`, in \`test -f\`/\`ls\`/\`stat\`, ` +
          `as a redirection target, or in a different directory after \`cd\` / \`--cwd\` / \`-C\`.`
      }
    };
  }
  return { state: lines.join("\n"), questions };
}

async function askDecisionScriptSelect(
  candidate: Extract<JudgementCandidate, { kind: "decision" }>,
  at: LlmAttempt,
  input: CommandMonitorReviewInput,
  state: string,
  questions: Record<string, ReturnType<typeof decisionQuestion>>,
  scriptCandidates: readonly ScriptCandidate[],
  deadline: number
): Promise<Record<string, number>> {
  return recorded(candidate, at, input, "script_select", deadline, async () => {
    const { probabilities, result } = await requestDecisions(candidate, state, questions, remaining(deadline));
    const scores: Record<string, number> = {};
    for (const sc of scriptCandidates) {
      const answered = probabilities[sc.key]?.yes;
      if (typeof answered !== "number" || !Number.isFinite(answered) || answered < 0 || answered > 1) {
        throw new UnreadableAnswerError(result);
      }
      scores[sc.key] = answered;
    }
    const selectedCount = Object.values(scores).filter((p) => p >= MONITOR_CHECK_SCRIPT_THRESHOLD).length;
    return {
      value: scores,
      result,
      metadata: { candidates: scriptCandidates.length, selected: selectedCount, scores }
    };
  });
}

function extractRoughPathChunks(command: string): string[] {
  const chunks: string[] = [];
  const collect = (text: string, depth: number) => {
    for (const word of tokenizeShellWords(text)) {
      if (!word) continue;
      chunks.push(word);
      const eq = word.indexOf("=");
      if (eq > 0 && eq + 1 < word.length) {
        chunks.push(word.slice(eq + 1));
      }
      if (depth < 2 && /\s/.test(word)) {
        collect(word, depth + 1);
      }
    }
  };
  collect(command, 0);
  return chunks;
}

/** Splits shell text into words, preserving backslash-escaped whitespace and
 *  concatenated quoted/unquoted segments (e.g. `a\ b/c.py`, `"a b"/c.py`). */
function tokenizeShellWords(text: string): string[] {
  const words: string[] = [];
  let current = "";
  let hasWord = false;
  let quote: "'" | '"' | null = null;
  const flush = () => {
    if (!hasWord) return;
    words.push(current);
    current = "";
    hasWord = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length) {
        const next = text[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      current += text[i + 1]!;
      hasWord = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (/\s|[;|&<>()`]/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  flush();
  return words;
}

function clipScriptContent(content: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (content.length <= maxChars) return content;
  const suffix = "… (truncated)";
  const trimmed = content.endsWith(suffix) ? content.slice(0, -suffix.length) : content;
  return `${trimmed.slice(0, maxChars)}${suffix}`;
}

function hasScriptExtension(filePath: string): boolean {
  return SCRIPT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function looksLikeUrl(token: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token);
}

function isWithinRoot(normalizedPath: string, root: string): boolean {
  const cleanRoot = path.resolve(root);
  if (normalizedPath === cleanRoot || normalizedPath.startsWith(`${cleanRoot}${path.sep}`)) return true;
  try {
    const realRoot = fs.realpathSync.native(cleanRoot);
    if (realRoot !== cleanRoot && (normalizedPath === realRoot || normalizedPath.startsWith(`${realRoot}${path.sep}`))) {
      return true;
    }
  } catch {
    // Root does not exist on this host; resolved prefix check above suffices.
  }
  return false;
}

function isSensitivePath(filePath: string): boolean {
  const normalized = path.resolve(filePath);
  if (SENSITIVE_BASENAME_RE.test(path.basename(normalized))) return true;

  const home = os.homedir();
  const dataRoots = [
    resolveDataDir(),
    path.join(home, ".mandate"),
    path.join(home, ".mandate-dev")
  ];
  // Block Mandate's private runtime data directories, while allowing managed
  // code checkouts (`worktrees/`) and agent workspace scripts (`resources/`).
  for (const dataRoot of dataRoots) {
    if (isWithinRoot(normalized, dataRoot)) {
      if (!isWithinRoot(normalized, worktreesRoot(dataRoot)) && !isWithinRoot(normalized, resourcesRoot(dataRoot))) {
        return true;
      }
    }
  }

  const blockedRoots = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".kube"),
    path.join(home, ".config", "gh"),
    "/etc",
    "/proc",
    "/dev",
    "/sys"
  ];
  for (const root of blockedRoots) {
    if (isWithinRoot(normalized, root)) return true;
  }
  return false;
}

function readBoundedUtf8File(filePath: string, maxChars: number): string | null {
  let fd: number | null = null;
  try {
    const lstat = fs.lstatSync(filePath);
    if (!lstat.isFile()) return null;
    fd = fs.openSync(filePath, "r");
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.size === 0) return null;
    const toRead = Math.min(fstat.size, SCRIPT_MAX_READ_BYTES);
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const read = fs.readSync(fd, buf, offset, toRead - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) return null; // Binary file
    const decoded = slice.toString("utf8").trimEnd();
    if (!decoded.trim()) return null;
    const truncatedByBytes = fstat.size > offset;
    if (decoded.length > maxChars) return `${decoded.slice(0, maxChars)}… (truncated)`;
    return truncatedByBytes ? `${decoded}… (truncated)` : decoded;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function codeFenceFor(content: string): string {
  const matches = content.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, longest + 1));
}

function formatRecentMessages(messages: readonly AgentMessage[], registeringCommand: string): string[] {
  const trimmedCmd = registeringCommand.trim();
  const selected: string[] = [];
  let usedChars = 0;

  for (let i = messages.length - 1; i >= 0 && selected.length < RECENT_MESSAGES_MAX; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === "system") continue;
    if (msg.source === "runtime-context" || msg.source === "compression") continue;
    if (selected.length === 0 && isCurrentMonitorRegisterMessage(msg, trimmedCmd)) continue;
    const formatted = formatMessage(msg);
    if (!formatted) continue;
    if (selected.length > 0 && usedChars + formatted.length > RECENT_CONTEXT_BUDGET_CHARS) break;
    selected.push(formatted);
    usedChars += formatted.length;
  }
  return selected.reverse();
}

function isCurrentMonitorRegisterMessage(msg: AgentMessage, trimmedCmd: string): boolean {
  if (msg.role !== "assistant" || msg.content.type !== "assistant" || !msg.content.toolCalls?.length) return false;
  return msg.content.toolCalls.some((call) => {
    if (call.toolName !== "monitor" || !call.args || typeof call.args !== "object") return false;
    const args = call.args as Record<string, unknown>;
    if (args.action !== "register" || !args.command || typeof args.command !== "object") return false;
    const run = (args.command as Record<string, unknown>).run;
    return typeof run === "string" && run.trim() === trimmedCmd;
  });
}

function formatMessage(msg: AgentMessage): string | null {
  const content = msg.content;
  if (content.type === "text") {
    const text = content.text.trim();
    if (!text) return null;
    return `[${msg.role}/${msg.source}] ${clip(text, MESSAGE_CLIP_CHARS)}`;
  }
  if (content.type === "assistant") {
    const parts: string[] = [];
    if (content.text?.trim()) parts.push(clip(content.text.trim(), MESSAGE_CLIP_CHARS));
    if (content.toolCalls?.length) {
      const calls = content.toolCalls.map((call) => `${call.toolName}(${clip(safeStringify(call.args), TOOL_ARGS_CLIP_CHARS)})`);
      parts.push(`toolCalls: ${calls.join("; ")}`);
    }
    return parts.length > 0 ? `[assistant] ${parts.join(" | ")}` : null;
  }
  if (content.type === "tool_result") {
    if (content.isError) {
      return `[tool_error:${content.toolName}] ${clip(content.error ?? "error", MESSAGE_CLIP_CHARS)}`;
    }
    if (isToolImageResultContent(content.result)) {
      return `[tool_result:${content.toolName}] ${clip(content.result.message, MESSAGE_CLIP_CHARS)}`;
    }
    const text = typeof content.result === "string" ? content.result : safeStringify(content.result);
    if (!text.trim()) return null;
    return `[tool_result:${content.toolName}] ${clip(text.trim(), MESSAGE_CLIP_CHARS)}`;
  }
  return null;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("monitor check timed out")), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([promise, expired]).then(
    (value) => {
      clearTimeout(timer);
      if (Date.now() > deadline) throw new Error("monitor check timed out");
      return value;
    },
    (err: unknown) => {
      clearTimeout(timer);
      throw err;
    }
  );
}

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error("monitor check timed out");
  return ms;
}
