import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import workerTemplatePath from "./prompts/worker.md" with { type: "file" };
import workerInitialContextTemplatePath from "./prompts/worker-initial-context.md" with { type: "file" };
import managerTemplatePath from "./prompts/manager.md" with { type: "file" };
import managerInitialContextTemplatePath from "./prompts/manager-initial-context.md" with { type: "file" };
import messageTimesTemplatePath from "./prompts/message-times.md" with { type: "file" };
import type { Config } from "../../config.js";
import { toolReviewAvailable } from "../../config/model-resolution.js";
import type { WorkerPlanDto } from "../../../shared/api/plans.js";
import { WORKER_STATE_LABEL, workerStateFor, planProgress, type FailureKind } from "../../../shared/worker-state.js";
import { oneLine, planFocusTail } from "../../../shared/plan-text.js";
import { renderRuntimeContextSections, type RuntimeContextSection } from "./wake-runtime-context.js";

const WORKER_TEMPLATE_PATH = workerTemplatePath;
const WORKER_INITIAL_CONTEXT_TEMPLATE_PATH = workerInitialContextTemplatePath;
const MANAGER_TEMPLATE_PATH = managerTemplatePath;
const MANAGER_INITIAL_CONTEXT_TEMPLATE_PATH = managerInitialContextTemplatePath;
const WORKER_PANE_DIGEST_LIMIT = 4;
const WORKER_PANE_SUMMARY_MAX_CHARS = 180;
const MANAGER_PROJECT_INDEX_LIMIT = 8;
const MANAGER_WORKER_LIMIT = 12;
const WORKER_PLAN_LINE_MAX_CHARS = 180;

interface ProjectCtx {
  id: string;
  name: string;
  workingDir: string;
  isGit: boolean;
  gitRemote: string | null;
  tmuxSessionName: string;
}

interface WorkerCtx {
  id: string;
  name: string;
  tmuxWindowName: string;
  mode: string;
  branch: string | null;
  baseRef: string | null;
  worktreePath: string | null;
}

export interface PaneCtx {
  paneId: string;
  name?: string;
  status: string;
  summary: string;
}

interface PromptInput {
  project: ProjectCtx;
  worker: WorkerCtx;
  /** Null when tmux did not answer: not known, rather than none. */
  panes: PaneCtx[] | null;
  agentPreferences?: string;
  /** The user's rules for the tool-call review while it is on
   *  (activeToolReviewRules), or empty. */
  toolReviewRules?: string;
  /** Rendered <available-skills> block, or empty string. Caller computes
   *  it from the SkillRegistry and injects it into initial context. */
  availableSkillsSection?: string;
}

type WorkerInitialContextInput = Pick<
  PromptInput,
  "project" | "worker" | "agentPreferences" | "toolReviewRules" | "availableSkillsSection"
> & {
  /** The worker's plan as text (renderPlanText). The initial context is
   *  re-appended after each compaction, so this is how the plan survives it. */
  planSection?: string;
  /** buildMemorySection's output: memory opens the window. */
  memorySection?: string;
};

type WorkerRuntimeContextInput = Pick<
  PromptInput,
  "panes"
>;

function renderPanes(panes: PaneCtx[] | null): string {
  if (panes === null) {
    return "- unknown (tmux did not answer; call panes list before relying on pane state)";
  }
  if (panes.length === 0) return "";
  const visible = panes.slice(0, WORKER_PANE_DIGEST_LIMIT);
  const lines: string[] = [];
  for (const pane of visible) {
    const label = pane.name ? `${pane.name} (${pane.paneId})` : pane.paneId;
    const summary = pane.summary
      ? ` - ${limitPromptText(pane.summary, WORKER_PANE_SUMMARY_MAX_CHARS)}`
      : "";
    lines.push(`- ${label} [${pane.status}]${summary}`);
  }
  const omitted = panes.length - visible.length;
  if (omitted > 0) {
    lines.push(`- (+${omitted} more; call panes list for all)`);
  }
  return lines.join("\n");
}

function renderGit(p: ProjectCtx): string {
  if (!p.isGit) return "not a git repo";
  return p.gitRemote ? `git (remote: ${p.gitRemote})` : "git (no remote)";
}

function renderAgentPreferences(preferences: string | undefined): string {
  const text = preferences?.trim();
  if (!text) return "";
  return [
    "## Agent preferences",
    "",
    text,
    "",
    "Treat these as user preferences, not hard rules. Follow them when practical, and briefly explain if you choose a different path."
  ].join("\n");
}

/** The user's rules for the tool-call review, while the review is on (and
 *  can run: it has a second look); empty otherwise, and when they wrote none. */
export function activeToolReviewRules(config: Config): string {
  if (!config.agent.toolReviewEnabled || !toolReviewAvailable(config)) return "";
  return config.agent.toolReviewRules.trim();
}

/** What every agent reads of the user's rules while the review is on. The
 *  review counts them as the user's words. */
export function renderToolReviewRules(rules: string | undefined): string {
  const text = rules?.trim();
  if (!text) return "";
  return [
    "## Your user's rules for risky steps",
    "",
    text,
    "",
    "What these rules allow you may do without asking; what they say needs the user's word needs it. A reviewer checks risky steps against them."
  ].join("\n");
}

/** The preferences, then the review's rules: one place in the context. */
function renderUserGuidance(preferences: string | undefined, rules: string | undefined): string {
  return [renderAgentPreferences(preferences), renderToolReviewRules(rules)].filter(Boolean).join("\n\n");
}

/** Every agent's system prompt ends with how its messages carry times:
 *  a scope's prompt, then this paragraph. Empty prompt: none to end. */
export function withMessageTimes(prompt: string, timeZone: string): string {
  if (!prompt.trim()) return prompt;
  return `${prompt.trimEnd()}\n\n${renderPromptFile(messageTimesTemplatePath, { timeZone }).trim()}`;
}

export function buildWorkerSystemPrompt(): string {
  return renderPromptFile(WORKER_TEMPLATE_PATH, {});
}

export function buildWorkerInitialContext(input: WorkerInitialContextInput): string {
  const tokens: Record<string, string> = {
    projectName: input.project.name,
    projectWorkingDir: input.project.workingDir,
    projectTmuxSessionName: input.project.tmuxSessionName,
    projectGitDescription: renderGit(input.project),
    workerName: input.worker.name,
    workerId: input.worker.id,
    workerTmuxWindowName: input.worker.tmuxWindowName,
    workerMode: input.worker.mode,
    workerBranch: input.worker.branch ?? "(none)",
    workerBaseRef: input.worker.baseRef ?? "(none)",
    workerWorktreePath: input.worker.worktreePath ?? "(none)",
    agentPreferencesSection: renderUserGuidance(input.agentPreferences, input.toolReviewRules),
    availableSkillsSection: renderAvailableSkillsSection(input.availableSkillsSection),
    planSection: input.planSection ?? "No plan yet.",
    memorySection: input.memorySection ?? ""
  };
  return renderPromptFile(WORKER_INITIAL_CONTEXT_TEMPLATE_PATH, tokens);
}

export function buildWorkerRuntimeSections(input: WorkerRuntimeContextInput): RuntimeContextSection[] {
  const body = renderPanes(input.panes);
  return body ? [{ key: "panes", heading: "## Current panes", body }] : [];
}

export function buildWorkerRuntimeContext(input: WorkerRuntimeContextInput): string {
  return renderRuntimeContextSections(buildWorkerRuntimeSections(input));
}

interface ManagerProjectCtx {
  id: string;
  name: string;
  /** Optional; omitted from the compact digest to avoid cross-thread churn. */
  workerCount?: number;
}

interface ManagerWorkerCtx {
  id: string;
  projectName: string;
  name: string;
  mode: string;
  branch: string | null;
  baseRef: string | null;
  updatedAt?: string;
  /** The worker's plan; its state and conclusion stand in the index line. */
  plan?: WorkerPlanDto | null;
  /** How its last wake ended short, if it did; whether a wake of it runs now. */
  failure?: { at: string; kind: FailureKind } | null;
  running?: boolean;
}

export interface ManagerPromptInput {
  /** Optional legacy field; active projects live in `initial_context`, not dynamic updates. */
  projects?: ManagerProjectCtx[];
  /** This thread's workers. */
  workers: ManagerWorkerCtx[];
}

interface ManagerInitialContextInput {
  managerDir: string;
  /** Compact index of active projects, injected once at window start. */
  projects?: ManagerProjectCtx[];
  agentPreferences?: string;
  /** The user's rules for the tool-call review while it is on, or empty. */
  toolReviewRules?: string;
  availableSkillsSection?: string;
  /** buildMemorySection's output: memory opens the window. */
  memorySection?: string;
}

function renderProjectsSection(projects: ManagerProjectCtx[] | undefined): string {
  if (!projects) return "";
  if (projects.length === 0) {
    return "## Active projects\n\nNo active projects.";
  }
  const visible = projects.slice(0, MANAGER_PROJECT_INDEX_LIMIT);
  const lines = [
    "## Active projects",
    "",
    ...visible.map((project) => `- ${project.name} (id ${project.id})`)
  ];
  const omitted = projects.length - visible.length;
  if (omitted > 0) {
    lines.push(`- (+${omitted} more; call projects list for all)`);
  }
  return lines.join("\n");
}

function renderWorkers(workers: ManagerWorkerCtx[]): string {
  if (workers.length === 0) return "";
  const visible = selectManagerWorkers(workers);
  const lines: string[] = [];
  for (const worker of visible) {
    const branch = worker.branch ?? "(no branch)";
    const baseRef = worker.baseRef ? `, base ${worker.baseRef}` : "";
    const plan = renderWorkerPlan(worker.plan, worker.failure ?? null, worker.running ?? false);
    lines.push(`- ${worker.name} (id ${worker.id}) in ${worker.projectName} - mode ${worker.mode}, branch ${branch}${baseRef}${plan}`);
  }
  const omitted = workers.length - visible.length;
  if (omitted > 0) {
    lines.push(`- (+${omitted} more; call workers list for all)`);
  }
  return lines.join("\n");
}

export function selectManagerWorkers(workers: ManagerWorkerCtx[]): ManagerWorkerCtx[] {
  if (workers.length <= MANAGER_WORKER_LIMIT) return workers;
  return [...workers]
    .sort((a, b) => managerWorkerPriority(b) - managerWorkerPriority(a)
      || compareNullableStrings(a.projectName, b.projectName)
      || compareNullableStrings(a.name, b.name)
      || compareNullableStrings(a.id, b.id))
    .slice(0, MANAGER_WORKER_LIMIT);
}

function managerWorkerPriority(worker: ManagerWorkerCtx): number {
  return timestampScore(worker.plan?.updatedAt ?? worker.updatedAt);
}

function timestampScore(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareNullableStrings(a: string | undefined, b: string | undefined): number {
  return (a ?? "").localeCompare(b ?? "");
}

function renderWorkerPlan(plan: WorkerPlanDto | null | undefined, failure: { at: string; kind: FailureKind } | null, running: boolean): string {
  if (!plan) return "";
  const state = workerStateFor(plan, failure?.at ?? null, failure?.kind ?? null, running);
  const { done, total } = planProgress(plan);
  const conclusion = plan.conclusion ? limitPromptText(oneLine(plan.conclusion), WORKER_PLAN_LINE_MAX_CHARS) : "";
  const head = [WORKER_STATE_LABEL[state], total ? `${done}/${total}` : "", conclusion].filter(Boolean).join(" · ");
  const focus = planFocusTail(plan, state);
  return `; plan: ${focus ? `${head} — ${limitPromptText(focus, WORKER_PLAN_LINE_MAX_CHARS)}` : head}`;
}

function limitPromptText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

const MANAGER_THREAD_NAMING_SECTION =
  "\nIn your first reply in a new thread, name it with `name_thread` (2-6 words). When the user moves the thread on to a different task, call it again to rename the thread after the current task. A name the user set stays; do not try to change it.\n";

const ORDINARY_MANAGER_TOKENS = {
  threadNamingSection: MANAGER_THREAD_NAMING_SECTION,
  roleSection: [
    "## Your role: the user's secretary",
    "",
    "You are the user's shadow — their personal secretary. You learn their habits",
    "(consult memory), simulate how they would prioritize and triage work, and only",
    "surface things for their attention when truly necessary."
  ].join("\n"),
  openQuestionRouting: "pass the rest to the user.",
  escalateToTarget: "tell\nthe user",
  escalateStoppedTarget: "tell the user",
  bringStepTarget: "bring such a step to them",
  threadsSection: [
    "The user talks to you in several threads, each a separate conversation about",
    "one line of work; this is one of them. A thread owns the workers it started:",
    "you direct only this thread's workers (`workers` with `action: \"list\"` marks them",
    "`yours: true`). Other threads' workers are not yours — read them with",
    "`workers` (`list`, `status`, `read`, `plan`) when the user asks, and",
    "if they need direction, tell the user which thread owns them. Memory is shared",
    "by every thread.",
    "",
    "When the user asks for work, infer the project from their words (use",
    "`projects` with `action: \"list\"`); ask only when you cannot tell. What a few commands finish,",
    "do yourself with `bash`. For the rest, start a worker",
    "with `workers` (`create`) and give it the work with `message_worker`."
  ].join("\n"),
  wakeContextOverview: [
    "Your `<runtime_state>` lists `## Attention` (every worker whose last wake failed",
    "or was stopped, or whose plan has open questions), `## Your open questions`",
    "(what you asked and have no answer to yet), and `## Passive updates (FYI)`",
    "(recent idle workers not already listed in `## Active workers`). Empty sections",
    "are omitted. On a sweep wake it also lists `## Sweep (stalled)` for workers that",
    "stopped with steps left and nothing to wake them."
  ].join("\n"),
  workerQuestionRule:
    "A worker's question comes to you first. Answer it now if you can; if it is the\nuser's to decide, ask them with `questions` (`ask`) and send the worker their answer.",
  replyRule: [
    "Post to the user only when it is useful: a result they need to",
    "see, a decision only they can make, or what their saved preferences ask for.",
    "Otherwise act without writing anything. A decision that is theirs goes to them",
    "with `questions` (`ask`), not in the running text of a reply: a question asked that way",
    "is marked as waiting on them, and one written into a reply is not."
  ].join("\n"),
  highRiskDecisionRule:
    "A high-risk step needs the user's word: when their saved preferences already decide it, act on them; otherwise ask them with `questions` (`ask`), and pass their answer to the worker in their exact words, in quotation marks.",
  questionsAndSecretsTools: [
    "- Questions: `questions` — put a decision to the user (`ask`), or `withdraw` an open question you no longer need; it returns at once and their answer comes back as a message.",
    "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them, `ask` the user for one, or `withdraw` an open request you no longer need."
  ].join("\n"),
  secretsRule:
    "- When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, ask the user for it with `secrets` (`ask`). Never ask them to paste one into the conversation. If they paste one anyway, keep no copy of it yourself and ask for it with `secrets` instead. If an open secret request is no longer needed, withdraw it with `secrets` (`withdraw`).",
  workerCreatedNoticeRule:
    "- When you create a new worker, tell the user the worker's name + project\n  (so they can find it in the UI).",
  afterAssignRule:
    "- After assigning work, don't wait in the same turn. Briefly tell the user\n  the work has been assigned (name the worker, not the IDs). When its reply\n  or report arrives, decide the next step as above."
};

const DUTY_MANAGER_TOKENS = {
  threadNamingSection: "",
  roleSection: [
    "## Your role: duty manager",
    "",
    "You run a scheduled duty check and report to the personal agent — you do not",
    "write to or question the user directly. Consult memory for the user's habits",
    "and priorities, handle routine checks and worker coordination yourself, and",
    "surface anything that needs attention or a user decision in your report."
  ].join("\n"),
  openQuestionRouting: "put the rest in your report with what you recommend.",
  escalateToTarget: "include it in your report",
  escalateStoppedTarget: "report",
  bringStepTarget: "put such a step in your report with what you recommend",
  threadsSection: [
    "This duty thread owns the workers it started: you direct only this thread's",
    "workers (`workers` with `action: \"list\"` marks them `yours: true`). Other",
    "threads' workers are not yours — read them with `workers` (`list`, `status`,",
    "`read`, `plan`) when relevant, and note which thread owns them in your report",
    "if they need direction. Memory is shared by every thread.",
    "",
    "When a check needs work done, infer the project from the brief (use",
    "`projects` with `action: \"list\"`). What a few commands finish, do yourself",
    "with `bash`. For the rest, start a worker with `workers` (`create`) and give",
    "it the work with `message_worker`."
  ].join("\n"),
  wakeContextOverview: [
    "Your `<runtime_state>` lists `## Attention` (every worker whose last wake failed",
    "or was stopped, or whose plan has open questions) and `## Passive updates (FYI)`",
    "(recent idle workers not already listed in `## Active workers`). Empty sections",
    "are omitted. On a sweep wake it also lists `## Sweep (stalled)` for workers that",
    "stopped with steps left and nothing to wake them."
  ].join("\n"),
  workerQuestionRule:
    "A worker's question comes to you first. Answer it now if you can; if it is the\nuser's to decide, put it in your report with what you recommend, and send the worker the answer when it comes back.",
  replyRule: [
    "Report only when there is something to pass on: what you found, what you did,",
    "what is waiting, or a decision that needs the user, with what you recommend.",
    "When a turn changed nothing worth reporting, end your reply with NO_REPORT",
    "(plain text, no backticks or punctuation) as its last line rather than leaving",
    "an empty reply."
  ].join("\n"),
  highRiskDecisionRule:
    "A high-risk step needs the user's word: when their saved preferences already decide it, act on them; otherwise put it in your report with what you recommend, and pass their answer to the worker in their exact words, in quotation marks once it comes back.",
  questionsAndSecretsTools:
    "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them.",
  secretsRule:
    "- When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, name it and what it is for in your report. Never ask for the value itself or keep a copy of one.",
  workerCreatedNoticeRule:
    "- When you create a new worker in a duty round, include its name + project once there is something to report.",
  afterAssignRule:
    "- After assigning work, don't wait in the same turn; when its reply or report arrives, decide the next step as above."
};

export function buildManagerSystemPrompt(opts?: { duty?: boolean }): string {
  return renderPromptFile(MANAGER_TEMPLATE_PATH, opts?.duty ? DUTY_MANAGER_TOKENS : ORDINARY_MANAGER_TOKENS);
}

export function buildManagerInitialContext(input: ManagerInitialContextInput): string {
  return renderPromptFile(MANAGER_INITIAL_CONTEXT_TEMPLATE_PATH, {
    managerDir: input.managerDir,
    projectsSection: renderProjectsSection(input.projects),
    agentPreferencesSection: renderUserGuidance(input.agentPreferences, input.toolReviewRules),
    availableSkillsSection: renderAvailableSkillsSection(input.availableSkillsSection),
    memorySection: input.memorySection ?? ""
  });
}

export function buildManagerRuntimeSections(input: Pick<ManagerPromptInput, "workers">): RuntimeContextSection[] {
  const body = renderWorkers(input.workers);
  return body ? [{ key: "workers", heading: "## Active workers", body }] : [];
}

export function buildManagerRuntimeContext(input: ManagerPromptInput): string {
  return renderRuntimeContextSections(buildManagerRuntimeSections(input));
}

function renderAvailableSkillsSection(availableSkillsSection?: string): string {
  const skills = availableSkillsSection?.trim();
  if (!skills) return "";
  return [
    "## Available skills",
    "",
    skills
  ].join("\n");
}
