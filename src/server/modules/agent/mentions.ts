import type { TaskBoardService } from "../task-board/task-board-service.js";
import { renderTaskBlock } from "../task-board/task-text.js";
import { localTimeZone } from "../../platform/time/agent-time.js";
import type { AgentScope, AgentStore } from "./agent-store.js";
import type { CanvasStore } from "../canvas/canvas-store.js";
import type { SkillRegistry } from "../skills/skill-registry.js";
import type { SkillScope } from "../skills/skill-frontmatter.js";
import type { WorkersStore } from "../workers/workers-store.js";
import { MENTION_LIMIT, mentionLabel, type Mention } from "../../../shared/mentions.js";

export interface MentionDeps {
  agentStore: Pick<AgentStore, "getThreadById">;
  /** Without it no canvas is mentioned. */
  canvases?: Pick<CanvasStore, "getMetaById"> | Pick<CanvasStore, "getById">;
  /** Without it no task is mentioned. */
  taskBoard?: Pick<TaskBoardService, "detail">;
  /** Without it no skill is mentioned. */
  skills?: Pick<SkillRegistry, "getEntry" | "learnedSource">;
  /** Resolves a worker's projectId when validating project-scoped learned skills. */
  workers?: Pick<WorkersStore, "getById">;
  /** The personal agent's name, as a task's comments name it. */
  agentName?: () => string;
  timeZone?: () => string;
  now?: () => number;
}

/** Where a sent message is going: a known thread id, or a worker target whose
 *  thread may not have been created yet. */
export type MentionConversation =
  | string
  | { threadId: string | null; scope: AgentScope; scopeId?: string | null };

interface ResolvedConversation {
  threadId: string | null;
  scope: AgentScope | null;
  scopeId: string | null;
}

function resolveConversation(deps: MentionDeps, conversation: MentionConversation): ResolvedConversation {
  if (typeof conversation === "string") {
    const thread = deps.agentStore.getThreadById(conversation);
    return { threadId: conversation, scope: thread?.scope ?? null, scopeId: thread?.scopeId ?? null };
  }
  const thread = conversation.threadId ? deps.agentStore.getThreadById(conversation.threadId) : null;
  return {
    threadId: conversation.threadId,
    scope: conversation.scope,
    scopeId: conversation.scopeId ?? thread?.scopeId ?? null
  };
}

function toSkillScope(scope: AgentScope | null): SkillScope | null {
  if (scope === "personal" || scope === "side_chat") return "personal";
  if (scope === "manager" || scope === "worker") return scope;
  return null;
}

/** A task as the conversation's reader gets it: the personal agent the
 *  comments it has not answered, a manager the latest. */
function taskText(deps: MentionDeps, conv: ResolvedConversation, id: string): string | undefined {
  const task = deps.taskBoard?.detail(id);
  if (!task) return undefined;
  const reader = conv.scope === "personal" ? "personal" : "manager";
  return renderTaskBlock(task, reader, {
    timeZone: deps.timeZone?.() ?? localTimeZone(), now: deps.now?.() ?? Date.now(),
    agentName: deps.agentName?.() ?? "the personal agent", max: TASK_MENTION_MAX_CHARS
  });
}

/** How much of a task one mention carries; the rest is cut with a marker. */
const TASK_MENTION_MAX_CHARS = 8_000;

/** Each kind of mention: whether an id may be named in a conversation, and
 *  the line the model reads for it. A kind added later is one entry here
 *  (and its source in the composer). */
const KINDS: Record<string, {
  valid(deps: MentionDeps, conv: ResolvedConversation, id: string): boolean;
  modelLine(mention: Mention): string;
  /** What the model reads, captured when the message is sent: a kind whose
   *  thing changes after, so the conversation the model sees does not. */
  capture?(deps: MentionDeps, conv: ResolvedConversation, id: string, label: string): string | undefined;
}> = {
  skill: {
    // A file skill readable by this scope, or an available learned skill visible to it.
    valid: (deps, conv, id) => {
      const skillScope = toSkillScope(conv.scope);
      if (!skillScope || !deps.skills) return false;
      if (deps.skills.getEntry(id, skillScope)) return true;
      const learned = deps.skills.learnedSource?.store.getByName(id);
      if (!learned || learned.status !== "available") return false;
      if (skillScope === "worker" && learned.where.scope === "project") {
        const projectId = conv.scopeId ? deps.workers?.getById(conv.scopeId)?.projectId ?? null : null;
        if (!projectId || learned.where.projectId !== projectId) return false;
      }
      return true;
    },
    modelLine: (m) => `[Mentioned skill "${m.id}"; load and follow it with skill({ action: "read", name: "${m.id}" }) before proceeding]`
  },
  thread: {
    // An open manager thread, not the conversation the message goes to (workers have no read_thread tool).
    valid: (deps, conv, id) => {
      if (conv.scope === "worker" || id === conv.threadId) return false;
      const thread = deps.agentStore.getThreadById(id);
      return Boolean(thread && thread.scope === "manager" && !thread.archivedAt);
    },
    modelLine: (m) => m.text ?? `[Mentioned thread "${m.label}", threadId ${m.id}; read it with read_thread]`,
    capture: (_deps, conv, id, label) =>
      conv.scope === "personal" || conv.scope === "side_chat"
        ? `[Mentioned thread "${label}", threadId ${id}; read it with threads (read)]`
        : undefined
  },
  canvas: {
    // A canvas that is there: the personal agent and a manager read every one.
    valid: (deps, conv, id) => {
      if (conv.scope === "worker" || !deps.canvases) return false;
      return Boolean("getMetaById" in deps.canvases ? deps.canvases.getMetaById(id) : deps.canvases.getById(id));
    },
    modelLine: (m) => `[Mentioned canvas "${m.label}", canvasId ${m.id}; read it with canvas (action read)]`
  },
  task: {
    // A task on the board, not deleted: managers have no tool to read one,
    // so the mention carries it.
    valid: (deps, conv, id) => {
      if (conv.scope === "worker") return false;
      const task = deps.taskBoard?.detail(id);
      return Boolean(task && !task.deletedAt);
    },
    modelLine: (m) => m.text ?? `[Task "${m.label}" (${m.id})]`,
    capture: taskText
  }
};

/** The registry's own entry for a kind: one an object inherits
 *  ("toString", "__proto__") is no kind. */
function kindOf(kind: string): (typeof KINDS)[string] | undefined {
  return Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
}

/** The mentions a sent message may carry: well formed, of a known kind, valid
 *  for its conversation, at most MENTION_LIMIT. The rest are dropped without
 *  a word: the message still goes. */
export function resolveMentions(deps: MentionDeps, conversation: MentionConversation, raw: unknown): Mention[] {
  if (!Array.isArray(raw)) return [];
  const conv = resolveConversation(deps, conversation);
  const kept: Mention[] = [];
  for (const entry of raw) {
    if (kept.length >= MENTION_LIMIT) break;
    if (!entry || typeof entry !== "object") continue;
    const { kind, id, label } = entry as { kind?: unknown; id?: unknown; label?: unknown };
    if (typeof kind !== "string" || typeof id !== "string" || !id || typeof label !== "string") continue;
    const oneLine = mentionLabel(label);
    const known = kindOf(kind);
    if (!oneLine || !known?.valid(deps, conv, id)) continue;
    const text = known.capture?.(deps, conv, id, oneLine);
    kept.push({ kind, id, label: oneLine, ...(text !== undefined ? { text } : {}) });
  }
  return kept;
}

/** The line the model reads for each mention, before the user's words. */
export function mentionModelLines(mentions: readonly Mention[]): string {
  return mentions.map((m) => {
    const known = kindOf(m.kind);
    return known ? `${known.modelLine(m)}\n` : "";
  }).join("");
}
