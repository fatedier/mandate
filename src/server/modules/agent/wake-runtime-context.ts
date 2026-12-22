import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage, AgentStore, RuntimeSectionBaselineEntry } from "./agent-store.js";
import { demoteMarkdownHeadings, renderNotesIndex } from "../personal/personal-context.js";
import { applyFileEdits } from "./tools/apply-file-edits.js";
import { markFileRead } from "./tools/file-read-tracker.js";
import { unwrapDeferredToolCall } from "../../../shared/deferred-tools.js";
import { oneLine } from "../../../shared/plan-text.js";
import { askedOf, questionInOneLine, withdrawnOf } from "../../../shared/questions.js";
import { sha256 } from "../../platform/crypto/hash.js";

/** One named dynamic section in a scope's runtime state.
 *  Sections with empty bodies are omitted from full snapshots and emitted as
 *  `(none)` when transitioning from non-empty to empty in an incremental update. */
export interface RuntimeContextSection {
  /** Stable identifier for per-section change tracking (e.g. "threads", "workers", "notes"). */
  key: string;
  /** Markdown heading rendered above the body (e.g. "## Threads"). May be empty for raw blocks. */
  heading: string;
  /** Section body. Empty or whitespace-only bodies are treated as absent. */
  body: string;
}

/** Stored representation of one section inside `metadata.runtimeSections`.
 *  `body: null` marks a section that was cleared in a `sections` update. */
export interface PersistedRuntimeSection {
  key: string;
  heading: string;
  body: string | null;
}

/** What a scope's runtime context builder may return: structured sections
 *  (preferred, enabling exact per-section updates), a raw string, or null. */
export type RuntimeContextOutput = string | readonly RuntimeContextSection[] | null;

export const SECTIONS_CONTEXT_MODE = "sections";
export const COMPACT_CONTEXT_MODE = "compact";

/** Minimum length (chars) of a changed section before emitting a line-level
 *  delta instead of replacing the whole section. Short sections stay full. */
export const LINE_DELTA_MIN_SECTION_CHARS = 400;
/** Maximum ratio of rendered line-delta length to full section length; if a
 *  change touches most of the section, emit the full replacement instead. */
export const LINE_DELTA_MAX_RATIO = 0.6;
/** Maximum consecutive line-delta updates for the same section key before
 *  emitting a full section to re-anchor long conversations. */
export const LINE_DELTA_MAX_STREAK = 8;
/** Upper bound on `prevMid * nextMid` DP cells when computing LCS line diffs. */
const LINE_DELTA_MAX_DP_CELLS = 250_000;

/** The scheduler's deps the context upkeep uses. Read at each use, not kept:
 *  the scheduler hands over its own deps object, which a test may change
 *  after the scheduler is built. */
export interface WakeRuntimeContextDeps {
  agentStore: AgentStore;
  buildSystemPrompt: (threadId: string) => string | Promise<string>;
  buildInitialContext?: (threadId: string) => string | null | Promise<string | null>;
  buildTasksContext?: (threadId: string) => string | null | Promise<string | null>;
  buildRuntimeContext?: (threadId: string) => RuntimeContextOutput | Promise<RuntimeContextOutput>;
  /** Whether a thread's runtime state updates send only changed/cleared
   *  sections instead of the full snapshot. Absent or false: full snapshot. */
  contextChangesOnly?: (threadId: string) => boolean;
  /** Whether building a thread's runtime context only reads: a turn that
   *  updated it already need not build it again (it updates once at most).
   *  Absent or false: built at every step, for a build that changes state
   *  (the personal agent's ends waits on what is gone). */
  contextReadsOnly?: (threadId: string) => boolean;
  /** Exact filesystem path of the thread's own `notes/index.md`, when it has
   *  one (personal, manager, or duty). Used to verify that an `edit`/`write`
   *  call actually targeted this thread's notes rather than an unrelated file. */
  notesIndexPathForThread?: (threadId: string) => string | null;
}

interface SectionSnapshot {
  heading: string;
  body: string;
}

interface SelfWriteEvent {
  keys: ReadonlySet<string>;
  pre: ReadonlyMap<string, SectionSnapshot>;
  post: ReadonlyMap<string, SectionSnapshot>;
  fullOverwrite: boolean;
}

interface PendingQuestionOp {
  key: "questions" | "open-questions";
  op: QuestionMutationOp;
  questionId: string;
  heading: string;
  line?: string;
  seqAtDispatch: number;
}

interface WakeRuntimeContextState {
  messageAppended: boolean;
  selfWriteEvents: SelfWriteEvent[];
  absorbedEventCount: number;
  pendingQuestionOps: PendingQuestionOp[];
}

const WRAPPED_DISPATCHERS = new WeakSet<object>();

interface NormalizedRuntimeState {
  sections: RuntimeContextSection[];
  sectionHashes: Record<string, string>;
  sectionHeadings: Record<string, string>;
  stateHash: string;
}

/** A thread's system message and its context messages (`[initial_context]`,
 *  then append-only `<runtime_state>` updates), kept in the prompt before each
 *  step. Begun and ended around each wake, which updates the context at most once. */
export class WakeRuntimeContext {
  private readonly stateByWake = new Map<string, WakeRuntimeContextState>();
  /** Per-thread serialization chain for mutating tool calls that affect
   *  runtime-context sections so parallel tool calls never interleave their
   *  pre/post snapshots. */
  private readonly selfWriteChains = new Map<string, Promise<void>>();

  constructor(private readonly deps: WakeRuntimeContextDeps) {}

  begin(wakeId: string): void {
    this.stateByWake.set(wakeId, { messageAppended: false, selfWriteEvents: [], absorbedEventCount: 0, pendingQuestionOps: [] });
  }

  end(wakeId: string): void {
    this.stateByWake.delete(wakeId);
  }

  /** Wraps a tool dispatcher so mutating tool calls targeting runtime-context
   *  sections capture exact pre/post snapshots for self-write baseline patching.
   *  Idempotent: wrapping an already-wrapped dispatcher returns it unchanged. */
  wrapToolDispatcher<
    D extends {
      dispatch(call: never, ctx: never): Promise<{ isError?: boolean; result?: unknown }>;
    }
  >(threadId: string, dispatcher: D): D {
    if (WRAPPED_DISPATCHERS.has(dispatcher)) {
      return dispatcher;
    }
    const rawDispatch = dispatcher.dispatch.bind(dispatcher) as (
      call: { toolName: string; args: unknown },
      ctx: { threadId: string; wakeId: string }
    ) => Promise<{ isError?: boolean; result?: unknown }>;
    const wrapped = Object.create(Object.getPrototypeOf(dispatcher)) as D;
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(dispatcher));
    wrapped.dispatch = ((call: { toolName: string; args: unknown }, ctx: { threadId: string; wakeId: string }) =>
      this.observeToolCall(threadId, ctx.wakeId, call, () => rawDispatch(call, ctx))) as D["dispatch"];
    WRAPPED_DISPATCHERS.add(wrapped);
    return wrapped;
  }

  /** Captures exact pre/post section snapshots around a single mutating tool
   *  call so only changes caused by that succeeded call advance the baseline,
   *  preserving any concurrent external edits in the same section. */
  async observeToolCall<T extends { isError?: boolean; result?: unknown }>(
    threadId: string,
    wakeId: string,
    call: { toolName: string; args: unknown },
    run: () => Promise<T>
  ): Promise<T> {
    const wakeContext = this.stateByWake.get(wakeId);
    if (!wakeContext || !this.deps.contextChangesOnly?.(threadId) || !this.deps.buildRuntimeContext) {
      return run();
    }
    const notesIndexPath = this.deps.notesIndexPathForThread
      ? this.deps.notesIndexPathForThread(threadId)
      : undefined;
    const match = selfWrittenSectionKeysForCall(call, { notesIndexPath });
    if (match.keys.size === 0) {
      return run();
    }

    return this.serializeSelfWrite(threadId, async () => {
      const preToolSeq = match.questionOp ? this.latestToolSeq(threadId) : 0;
      const pre = await this.snapshotSections(threadId, match.keys);
      const preForQuestions = match.questionOp && pre !== null
        ? this.overlayUnpersistedQuestionOps(threadId, wakeContext, pre, preToolSeq)
        : null;
      const preRawNotes = match.notesOp?.kind === "edit" ? readRawNotesFile(match.notesOp.rawPath) : null;
      const out = await run();
      if (!isSucceededToolOutcome(out) || pre === null) {
        return out;
      }
      if (match.questionOp) {
        const scope = this.deps.agentStore.getThreadById(threadId)?.scope ?? null;
        const effectivePre = preForQuestions ?? new Map(pre);
        const derived = deriveAttributableQuestionsPost(effectivePre, out.result, scope, match.questionOp);
        if (derived !== null) {
          const seqAtDispatch = this.latestToolSeq(threadId);
          wakeContext.pendingQuestionOps.push({
            key: derived.key,
            op: match.questionOp,
            questionId: derived.questionId,
            heading: derived.heading,
            ...(derived.line ? { line: derived.line } : {}),
            seqAtDispatch
          });
          wakeContext.selfWriteEvents.push({
            keys: new Set([derived.key]),
            pre: effectivePre,
            post: derived.post,
            fullOverwrite: false
          });
          this.persistPendingSelfWriteEvents(threadId, wakeId);
        }
        return out;
      }
      const post = await this.snapshotSections(threadId, match.keys);
      if (post !== null) {
        const attributablePost = match.notesOp
          ? deriveAttributableNotesPost(pre, post, match.notesOp, preRawNotes)
          : post;
        if (attributablePost !== null) {
          wakeContext.selfWriteEvents.push({
            keys: match.keys,
            pre,
            post: attributablePost,
            fullOverwrite: match.fullOverwrite
          });
          // Persist immediately after each succeeded self-write so a mid-wake
          // native -> ACP (or ACP -> ACP) fallback handoff sees the post-write
          // baseline before `runSteps` finishes.
          this.persistPendingSelfWriteEvents(threadId, wakeId);
        }
      }
      return out;
    });
  }

  private async serializeSelfWrite<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.selfWriteChains.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => current);
    this.selfWriteChains.set(threadId, chained);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.selfWriteChains.get(threadId) === chained) {
        this.selfWriteChains.delete(threadId);
      }
    }
  }

  private latestToolSeq(threadId: string): number {
    let seq = 0;
    this.deps.agentStore.forEachNewestFirst(threadId, (msg) => {
      seq = msg.seq;
      return false;
    }, { roles: ["tool"] });
    return seq;
  }

  private overlayUnpersistedQuestionOps(
    threadId: string,
    wakeContext: WakeRuntimeContextState,
    pre: ReadonlyMap<string, SectionSnapshot>,
    preToolSeq: number
  ): Map<string, SectionSnapshot> {
    if (wakeContext.pendingQuestionOps.length === 0) {
      return new Map(pre);
    }
    const minSeq = Math.min(...wakeContext.pendingQuestionOps.map((op) => op.seqAtDispatch));
    const persistedOps = new Set<string>();
    if (preToolSeq > minSeq) {
      this.deps.agentStore.forEachNewestFirst(threadId, (msg) => {
        const asked = askedOf(msg.content, msg.createdAt);
        if (asked) persistedOps.add(`ask:${asked.id}`);
        const withdrawn = withdrawnOf(msg.content);
        if (withdrawn) persistedOps.add(`withdraw:${withdrawn}`);
        return true;
      }, { afterSeq: minSeq, beforeSeq: preToolSeq + 1, roles: ["tool"] });
    }

    wakeContext.pendingQuestionOps = wakeContext.pendingQuestionOps.filter(
      (op) => !persistedOps.has(`${op.op}:${op.questionId}`)
    );

    const out = new Map(pre);
    for (const op of wakeContext.pendingQuestionOps) {
      const current = out.get(op.key) ?? null;
      const lines = current?.body ? current.body.split("\n") : [];
      const prefix = op.key === "questions" ? `- ${op.questionId} · ` : `[${op.questionId}] `;
      if (op.op === "ask" && op.line) {
        if (!lines.some((line) => line.startsWith(prefix))) {
          out.set(op.key, {
            heading: current?.heading ?? op.heading,
            body: [...lines, op.line].join("\n")
          });
        }
      } else if (op.op === "withdraw" && current) {
        const remaining = lines.filter((line) => !line.startsWith(prefix));
        if (remaining.length === 0) {
          out.delete(op.key);
        } else {
          out.set(op.key, { heading: current.heading, body: remaining.join("\n") });
        }
      }
    }
    return out;
  }

  private async snapshotSections(
    threadId: string,
    keys: ReadonlySet<string>
  ): Promise<Map<string, SectionSnapshot> | null> {
    try {
      const raw = await this.deps.buildRuntimeContext?.(threadId) ?? null;
      if (raw === null) return null;
      const state = normalizeRuntimeState(raw);
      const out = new Map<string, SectionSnapshot>();
      for (const section of state.sections) {
        if (keys.has(section.key)) {
          out.set(section.key, { heading: section.heading, body: section.body });
        }
      }
      return out;
    } catch {
      return null;
    }
  }

  /** Persists any unabsorbed self-write patches recorded during `wakeId`
   *  against the latest `runtime-context` message so subsequent wakes and
   *  mid-wake ACP handoffs see the post-write baseline while external edits
   *  still diff cleanly. */
  async recordSelfWriteBaseline(threadId: string, wakeId: string): Promise<void> {
    this.persistPendingSelfWriteEvents(threadId, wakeId);
  }

  private persistPendingSelfWriteEvents(threadId: string, wakeId: string): void {
    if (!this.deps.contextChangesOnly?.(threadId)) return;
    const wakeContext = this.stateByWake.get(wakeId);
    if (!wakeContext) return;
    const pendingEvents = wakeContext.selfWriteEvents.slice(wakeContext.absorbedEventCount);
    if (pendingEvents.length === 0) return;

    const active = this.deps.agentStore.getActiveMessages(threadId);
    const latest = latestRuntimeContextMessage(active);
    if (!latest) return;
    const prevHashes = readSectionHashes(latest);
    if (prevHashes === null) return;
    const prevHeadings = readSectionHeadings(latest);
    const { bodies: baseBodies } = readLatestSectionState(active);

    const existing = this.deps.agentStore.getRuntimeSectionBaseline?.(threadId) ?? null;
    const persistedOverrides = new Map<string, RuntimeSectionBaselineEntry>();
    if (existing && existing.afterSeq === latest.seq) {
      for (const entry of existing.sections) persistedOverrides.set(entry.key, entry);
    }

    const updatedOverrides = applySelfWriteEvents(
      prevHashes,
      prevHeadings,
      baseBodies,
      persistedOverrides,
      pendingEvents
    );

    if (updatedOverrides.size === 0) {
      this.deps.agentStore.clearRuntimeSectionBaseline?.(threadId);
    } else {
      this.deps.agentStore.saveRuntimeSectionBaseline?.(threadId, latest.seq, [...updatedOverrides.values()]);
    }
    wakeContext.absorbedEventCount = wakeContext.selfWriteEvents.length;
  }

  async ensurePromptContextMessages(threadId: string, wakeId: string): Promise<void> {
    if (!this.deps.agentStore.getSystemMessage(threadId)) {
      const systemPrompt = await this.deps.buildSystemPrompt(threadId);
      this.deps.agentStore.ensureSystemMessage(threadId, systemPrompt);
    }

    const active = this.deps.agentStore.getActiveMessages(threadId);
    const latest = latestRuntimeContextMessage(active);
    const wakeContext = this.stateByWake.get(wakeId);
    // Updated in this turn already, and the build only reads: nothing could
    // come of building it again (a turn updates its context once at most).
    if (latest && wakeContext?.messageAppended && this.deps.contextReadsOnly?.(threadId)) return;

    const rawState = await this.deps.buildRuntimeContext?.(threadId) ?? null;

    if (!latest) {
      const state = normalizeRuntimeState(rawState);
      if (await this.appendInitialContext(threadId, wakeId, state)) {
        this.markInjectedNotesRead(threadId, state);
      }
      return;
    }

    // `null` means this scope does not manage dynamic runtime state (for
    // example side chats, which inherit their fork-time snapshot). Keep
    // inherited context intact instead of clearing it.
    if (rawState === null) return;

    const state = normalizeRuntimeState(rawState);
    const useIncremental = Boolean(this.deps.contextChangesOnly?.(threadId));
    const persistedBaseline = useIncremental
      ? this.deps.agentStore.getRuntimeSectionBaseline?.(threadId) ?? null
      : null;
    const activeBaseline = persistedBaseline && persistedBaseline.afterSeq === latest.seq
      ? persistedBaseline
      : null;
    const pendingInWakeEvents = useIncremental && wakeContext
      ? wakeContext.selfWriteEvents.slice(wakeContext.absorbedEventCount)
      : [];

    if (!activeBaseline && pendingInWakeEvents.length === 0 && runtimeStateHash(latest) === state.stateHash) {
      this.markInjectedNotesRead(threadId, state);
      return;
    }
    // One update per wake keeps the prompt cache steady.
    if (wakeContext?.messageAppended) return;

    const prevHashes = readSectionHashes(latest);
    const prevHeadings = readSectionHeadings(latest);

    // Upgrade legacy prompt windows (written before structured per-section
    // metadata existed) by refreshing `[initial_context]` so durable fields
    // moved out of dynamic runtime state (identity, working dir, active
    // projects) are present before superseding the legacy runtime state body.
    if (prevHashes === null) {
      if (await this.appendInitialContext(threadId, wakeId, state)) {
        this.markInjectedNotesRead(threadId, state);
        return;
      }
    }

    if (useIncremental && prevHashes !== null) {
      const { bodies: prevBodies, deltaStreak } = readLatestSectionState(active);
      const persistedOverrides = new Map<string, RuntimeSectionBaselineEntry>();
      if (activeBaseline) {
        for (const entry of activeBaseline.sections) {
          persistedOverrides.set(entry.key, entry);
        }
      }
      const effectiveOverrides = pendingInWakeEvents.length > 0
        ? applySelfWriteEvents(prevHashes, prevHeadings, prevBodies, persistedOverrides, pendingInWakeEvents)
        : persistedOverrides;

      const effectivePrevHashes: Record<string, string> = { ...prevHashes };
      const effectivePrevHeadings: Record<string, string> = { ...prevHeadings };
      const absorbedOverrides = new Map<string, PersistedRuntimeSection>();

      for (const [key, entry] of effectiveOverrides) {
        if (entry.body === null || entry.hash === null) {
          delete effectivePrevHashes[key];
          delete effectivePrevHeadings[key];
          prevBodies.delete(key);
          deltaStreak.delete(key);
        } else {
          effectivePrevHashes[key] = entry.hash;
          effectivePrevHeadings[key] = entry.heading;
          prevBodies.set(key, entry.body);
        }
        absorbedOverrides.set(key, { key: entry.key, heading: entry.heading, body: entry.body });
      }

      const updated = diffRuntimeSections(effectivePrevHashes, effectivePrevHeadings, state);
      if (updated.length > 0) {
        const unchangedCount = state.sections.filter((s) => effectivePrevHashes[s.key] === state.sectionHashes[s.key]).length;
        const hasCleared = updated.some((u) => u.body === null);
        const renderedSections: RenderedRuntimeSection[] = [];
        const deltaKeys: string[] = [];
        for (const section of updated) {
          const prevBody = prevBodies.get(section.key);
          const streak = deltaStreak.get(section.key) ?? 0;
          if (
            section.body !== null &&
            prevBody !== undefined &&
            streak < LINE_DELTA_MAX_STREAK
          ) {
            const deltaBody = buildSectionLineDelta(prevBody, section.body);
            if (deltaBody !== null) {
              renderedSections.push({
                key: section.key,
                heading: section.heading,
                body: deltaBody,
                isLineDelta: true
              });
              deltaKeys.push(section.key);
              continue;
            }
          }
          renderedSections.push(section);
        }
        const hasAbsorbedClear = [...absorbedOverrides.values()].some((s) => s.body === null);
        // When every active section changed as a full replacement and nothing
        // was cleared (including absorbed self-clears) or omitted, the rendered
        // block is already a complete snapshot; tag it "compact" so ACP replay
        // can treat it as a baseline.
        const mode =
          unchangedCount > 0 || hasCleared || hasAbsorbedClear || deltaKeys.length > 0
            ? SECTIONS_CONTEXT_MODE
            : COMPACT_CONTEXT_MODE;
        // For incremental updates, also absorb any prior self-written section
        // baselines into `metadata.runtimeSections` so cold ACP replay and
        // future line diffs reconstruct the post-write state instead of rolling
        // back to the pre-write snapshot.
        let persistedSections: PersistedRuntimeSection[] = updated;
        if (mode === SECTIONS_CONTEXT_MODE && absorbedOverrides.size > 0) {
          const updatedKeys = new Set(updated.map((s) => s.key));
          persistedSections = [...updated];
          for (const [key, entry] of absorbedOverrides) {
            if (!updatedKeys.has(key)) persistedSections.push(entry);
          }
        }
        this.appendStateUpdate(threadId, wakeId, mode, persistedSections, renderedSections, deltaKeys, state);
        this.markInjectedNotesRead(threadId, state);
        this.deps.agentStore.clearRuntimeSectionBaseline?.(threadId);
        if (wakeContext) {
          wakeContext.messageAppended = true;
          wakeContext.absorbedEventCount = wakeContext.selfWriteEvents.length;
        }
        return;
      }
      // Every section hash matches after applying self-write baselines. Only
      // fall through to a full snapshot when non-overridden sections reordered.
      const prevOrder = Object.keys(prevHashes).filter((k) => !absorbedOverrides.has(k) && k in state.sectionHashes);
      const nextOrder = state.sections.map((s) => s.key).filter((k) => !absorbedOverrides.has(k) && k in prevHashes);
      if (arraysEqual(prevOrder, nextOrder)) {
        this.markInjectedNotesRead(threadId, state);
        return;
      }
      // Only section order changed with identical per-section hashes: fall
      // through to a full snapshot so the reorder is never dropped.
    }

    const fullSections = buildFullSnapshotSections(state, prevHeadings);
    if (fullSections.length === 0) return;
    this.appendStateUpdate(threadId, wakeId, COMPACT_CONTEXT_MODE, fullSections, fullSections, [], state);
    this.markInjectedNotesRead(threadId, state);
    this.deps.agentStore.clearRuntimeSectionBaseline?.(threadId);
    if (wakeContext) {
      wakeContext.messageAppended = true;
      wakeContext.absorbedEventCount = wakeContext.selfWriteEvents.length;
    }
  }

  /** Marks the thread's own `notes/index.md` as already read whenever its
   *  untruncated contents are confirmed readable and present in the active
   *  prompt context, so `edit` does not force a redundant `read` (including
   *  across server restarts). */
  private markInjectedNotesRead(threadId: string, state: NormalizedRuntimeState): void {
    const notesSection = state.sections.find((s) => s.key === "notes");
    if (!notesSection) return;
    const notesIndexPath = this.deps.notesIndexPathForThread?.(threadId) ?? null;
    if (!notesIndexPath) return;
    try {
      const resolved = path.resolve(notesIndexPath);
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return;
      const raw = fs.readFileSync(resolved, "utf8");
      const trimmed = raw.trim();
      const fullRendered = trimmed ? demoteMarkdownHeadings(trimmed) : "(empty)";
      if (renderNotesIndex(raw) !== fullRendered) return;
      if (!notesSection.body.includes(fullRendered)) return;
      markFileRead(threadId, resolved);
      const real = fs.realpathSync(resolved);
      if (real !== resolved) markFileRead(threadId, real);
    } catch {
      // Missing or unreadable file: leave edit/write's read-before-edit guard intact.
    }
  }

  /** A thread's first context: its initial context, running tasks, then live state.
   *  Returns true when a message was appended. */
  private async appendInitialContext(threadId: string, wakeId: string, state: NormalizedRuntimeState): Promise<boolean> {
    const initialParts: string[] = [];
    const initialContext = await this.deps.buildInitialContext?.(threadId);
    if (initialContext?.trim()) initialParts.push(initialContext.trim());
    const tasks = await this.deps.buildTasksContext?.(threadId);
    if (tasks?.trim()) initialParts.push(tasks.trim());
    const persistedSections: PersistedRuntimeSection[] = state.sections.map((s) => ({
      key: s.key,
      heading: s.heading,
      body: s.body
    }));
    const stateBlock = renderRuntimeStateBlock(persistedSections);
    if (stateBlock) initialParts.push(stateBlock);
    const initialBody = renderContextBody(initialParts);
    if (!initialBody) return false;
    const text = renderInitialContextMessage(initialBody);
    this.deps.agentStore.appendMessage({
      threadId,
      role: "user",
      source: "runtime-context",
      wakeId,
      content: {
        type: "text",
        text,
        metadata: {
          runtimeStateHash: state.stateHash,
          runtimeContextKind: "initial",
          runtimeContextMode: COMPACT_CONTEXT_MODE,
          runtimeSectionHashes: state.sectionHashes,
          runtimeSectionHeadings: state.sectionHeadings,
          runtimeSections: persistedSections
        }
      }
    });
    this.deps.agentStore.clearRuntimeSectionBaseline?.(threadId);
    const wakeContext = this.stateByWake.get(wakeId);
    if (wakeContext) wakeContext.messageAppended = true;
    return true;
  }

  private appendStateUpdate(
    threadId: string,
    wakeId: string,
    mode: typeof COMPACT_CONTEXT_MODE | typeof SECTIONS_CONTEXT_MODE,
    persistedSections: readonly PersistedRuntimeSection[],
    renderedSections: readonly RenderedRuntimeSection[],
    deltaKeys: readonly string[],
    state: NormalizedRuntimeState
  ): void {
    const text = renderRuntimeStateBlock(renderedSections);
    if (!text) return;
    this.deps.agentStore.appendMessage({
      threadId,
      role: "user",
      source: "runtime-context",
      wakeId,
      content: {
        type: "text",
        text,
        metadata: {
          runtimeStateHash: state.stateHash,
          runtimeContextKind: "update",
          runtimeContextMode: mode,
          runtimeSectionHashes: state.sectionHashes,
          runtimeSectionHeadings: state.sectionHeadings,
          runtimeSections: persistedSections,
          ...(deltaKeys.length > 0 ? { runtimeDeltaKeys: deltaKeys } : {})
        }
      }
    });
  }
}

/** Renders structured runtime context sections (without the `<runtime_state>`
 *  envelope) into plain Markdown, omitting empty sections. */
export function renderRuntimeContextSections(sections: readonly RuntimeContextSection[]): string {
  const rendered: string[] = [];
  for (const section of sections) {
    const body = section.body.trim();
    if (!body) continue;
    const heading = section.heading.trim();
    rendered.push(heading ? `${heading}\n${body}` : body);
  }
  return rendered.join("\n\n");
}

/** Normalizes any `RuntimeContextOutput` into plain Markdown text (or null when
 *  empty) for non-wake-loop consumers such as voice assistant seeding and tests. */
export function renderRuntimeContextOutput(output: RuntimeContextOutput): string | null {
  if (output === null) return null;
  if (typeof output === "string") {
    const trimmed = output.trim();
    return trimmed || null;
  }
  const rendered = renderRuntimeContextSections(output);
  return rendered || null;
}

interface RenderedRuntimeSection extends PersistedRuntimeSection {
  isLineDelta?: boolean;
}

/** Wraps one or more persisted sections (using `(none)` for cleared ones and
 *  `heading (changes)` for line-level deltas) in a
 *  `<runtime_state>...</runtime_state>` block. Returns "" when `sections` is empty. */
export function renderRuntimeStateBlock(sections: readonly RenderedRuntimeSection[]): string {
  const blocks: string[] = [];
  for (const section of sections) {
    const body = section.body === null ? "(none)" : section.body.trim();
    if (!body) continue;
    const rawHeading = section.heading.trim();
    const heading = section.isLineDelta
      ? rawHeading
        ? `${rawHeading} (changes)`
        : "(changes)"
      : rawHeading;
    blocks.push(heading ? `${heading}\n${body}` : body);
  }
  if (blocks.length === 0) return "";
  return `<runtime_state>\n${blocks.join("\n\n")}\n</runtime_state>`;
}

/** Which context message a message is, read back from the kind
 *  WakeRuntimeContext wrote. Null for any other message. */
export function runtimeContextKind(message: AgentMessage): "initial" | "update" | null {
  if (message.source !== "runtime-context") return null;
  if (message.content.type !== "text") return "update";
  return message.content.metadata?.runtimeContextKind === "initial" ? "initial" : "update";
}

/** Reads `metadata.runtimeSections` written by `WakeRuntimeContext`, returning
 *  null for legacy messages that predate structured per-section metadata. */
export function readPersistedRuntimeSections(message: AgentMessage): PersistedRuntimeSection[] | null {
  if (message.source !== "runtime-context" || message.content.type !== "text") return null;
  const raw = message.content.metadata?.runtimeSections;
  if (!Array.isArray(raw)) return null;
  const out: PersistedRuntimeSection[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.key !== "string" || typeof rec.heading !== "string") return null;
    if (rec.body !== null && typeof rec.body !== "string") return null;
    out.push({ key: rec.key, heading: rec.heading, body: rec.body });
  }
  return out;
}

function normalizeRuntimeState(output: RuntimeContextOutput): NormalizedRuntimeState {
  const sections: RuntimeContextSection[] = [];
  const seenKeys = new Set<string>();
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (trimmed) sections.push({ key: "__raw__", heading: "", body: trimmed });
  } else if (Array.isArray(output)) {
    for (const raw of output) {
      const body = raw.body.trim();
      if (!body) continue;
      const key = raw.key;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      sections.push({ key, heading: raw.heading.trim(), body });
    }
  }
  const sectionHashes: Record<string, string> = {};
  const sectionHeadings: Record<string, string> = {};
  for (const section of sections) {
    sectionHashes[section.key] = sha256(`${section.heading}\n${contextFingerprint(section.body)}`);
    sectionHeadings[section.key] = section.heading;
  }
  const stateHash = sections.length > 0
    ? sha256(sections.map((section) => `${section.key}\0${sectionHashes[section.key]!}`).join("\n"))
    : "";
  return { sections, sectionHashes, sectionHeadings, stateHash };
}

function diffRuntimeSections(
  prevHashes: Record<string, string>,
  prevHeadings: Record<string, string>,
  next: NormalizedRuntimeState
): PersistedRuntimeSection[] {
  const updated: PersistedRuntimeSection[] = [];
  for (const section of next.sections) {
    if (prevHashes[section.key] !== next.sectionHashes[section.key]) {
      updated.push({ key: section.key, heading: section.heading, body: section.body });
    }
  }
  for (const prevKey of Object.keys(prevHashes)) {
    if (!(prevKey in next.sectionHashes)) {
      updated.push({ key: prevKey, heading: prevHeadings[prevKey] ?? "", body: null });
    }
  }
  return updated;
}

function buildFullSnapshotSections(
  state: NormalizedRuntimeState,
  prevHeadings: Record<string, string>
): PersistedRuntimeSection[] {
  if (state.sections.length > 0) {
    return state.sections.map((s) => ({ key: s.key, heading: s.heading, body: s.body }));
  }
  const clearedKeys = Object.keys(prevHeadings);
  if (clearedKeys.length > 0) {
    return clearedKeys.map((key) => ({ key, heading: prevHeadings[key] ?? "", body: null }));
  }
  return [{ key: "__raw__", heading: "", body: null }];
}

function latestRuntimeContextMessage(messages: AgentMessage[]): AgentMessage | null {
  return [...messages].reverse().find((message) =>
    message.role === "user"
    && message.source === "runtime-context"
    && message.content.type === "text"
  ) ?? null;
}

function runtimeStateHash(message: AgentMessage): unknown {
  if (message.content.type !== "text") return null;
  return message.content.metadata?.runtimeStateHash ?? null;
}

function readSectionHashes(message: AgentMessage): Record<string, string> | null {
  if (message.content.type !== "text") return null;
  const raw = message.content.metadata?.runtimeSectionHashes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") return null;
    out[k] = v;
  }
  return out;
}

function readSectionHeadings(message: AgentMessage): Record<string, string> {
  if (message.content.type !== "text") return {};
  const raw = message.content.metadata?.runtimeSectionHeadings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function renderContextBody(parts: string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join("\n\n");
}

function renderInitialContextMessage(body: string): string {
  const text = body.trim();
  if (!text) return "";
  return `[initial_context]\n\n${text}`;
}

function readDeltaKeys(message: AgentMessage): Set<string> {
  if (message.content.type !== "text") return new Set();
  const raw = message.content.metadata?.runtimeDeltaKeys;
  if (!Array.isArray(raw)) return new Set();
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item) out.add(item);
  }
  return out;
}

/** Reconstructs each active section's latest full body and consecutive
 *  line-delta streak from persisted `runtimeSections` metadata in `active`. */
function readLatestSectionState(active: readonly AgentMessage[]): {
  bodies: Map<string, string>;
  deltaStreak: Map<string, number>;
} {
  const bodies = new Map<string, string>();
  const deltaStreak = new Map<string, number>();
  for (const message of active) {
    if (message.role !== "user" || message.source !== "runtime-context" || message.content.type !== "text") {
      continue;
    }
    const persisted = readPersistedRuntimeSections(message);
    if (!persisted) continue;
    const kind = message.content.metadata?.runtimeContextKind;
    const mode = message.content.metadata?.runtimeContextMode;
    const isBaseline = kind === "initial" || mode === COMPACT_CONTEXT_MODE;
    if (isBaseline) {
      bodies.clear();
      deltaStreak.clear();
      for (const s of persisted) {
        if (s.body !== null) {
          bodies.set(s.key, s.body);
          deltaStreak.set(s.key, 0);
        }
      }
      continue;
    }
    const deltaKeys = readDeltaKeys(message);
    for (const s of persisted) {
      if (s.body === null) {
        bodies.delete(s.key);
        deltaStreak.delete(s.key);
      } else {
        bodies.set(s.key, s.body);
        deltaStreak.set(s.key, deltaKeys.has(s.key) ? (deltaStreak.get(s.key) ?? 0) + 1 : 0);
      }
    }
  }
  return { bodies, deltaStreak };
}

const MARKDOWN_SUBHEADING_RE = /^#{1,6}\s+\S/;

type LineEditOp =
  | { kind: "same"; prevIdx: number; nextIdx: number }
  | { kind: "del"; prevIdx: number; line: string }
  | { kind: "add"; nextIdx: number; line: string };

function buildHeadingIndex(lines: readonly string[]): Array<string | null> {
  const out: Array<string | null> = new Array(lines.length);
  let current: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (MARKDOWN_SUBHEADING_RE.test(trimmed)) {
      current = trimmed;
      out[i] = null;
    } else {
      out[i] = current;
    }
  }
  return out;
}

/** Computes a compact `-/+` line-level delta between `prevBody` and `nextBody`
 *  (with nearest Markdown subheading headers for changed hunks). Returns null
 *  when a full section replacement is shorter, clearer, or safer. */
export function buildSectionLineDelta(prevBody: string, nextBody: string): string | null {
  const prevNorm = prevBody.replace(/\r\n/g, "\n").trim();
  const nextNorm = nextBody.replace(/\r\n/g, "\n").trim();
  if (nextNorm.length < LINE_DELTA_MIN_SECTION_CHARS || prevNorm.length === 0) {
    return null;
  }

  const prevLines = prevNorm.split("\n");
  const nextLines = nextNorm.split("\n");

  let prefix = 0;
  const minLen = Math.min(prevLines.length, nextLines.length);
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) {
    prefix++;
  }
  let prevEnd = prevLines.length - 1;
  let nextEnd = nextLines.length - 1;
  while (prevEnd >= prefix && nextEnd >= prefix && prevLines[prevEnd] === nextLines[nextEnd]) {
    prevEnd--;
    nextEnd--;
  }

  const prevMidLen = prevEnd - prefix + 1;
  const nextMidLen = nextEnd - prefix + 1;
  if (prevMidLen <= 0 && nextMidLen <= 0) return null;
  if (prevMidLen * nextMidLen > LINE_DELTA_MAX_DP_CELLS) return null;

  const ops: LineEditOp[] = [];
  if (prevMidLen === 0) {
    for (let j = 0; j < nextMidLen; j++) {
      ops.push({ kind: "add", nextIdx: prefix + j, line: nextLines[prefix + j]! });
    }
  } else if (nextMidLen === 0) {
    for (let i = 0; i < prevMidLen; i++) {
      ops.push({ kind: "del", prevIdx: prefix + i, line: prevLines[prefix + i]! });
    }
  } else {
    const stride = nextMidLen + 1;
    const dp = new Uint32Array((prevMidLen + 1) * stride);
    for (let i = prevMidLen - 1; i >= 0; i--) {
      const a = prevLines[prefix + i]!;
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = nextMidLen - 1; j >= 0; j--) {
        if (a === nextLines[prefix + j]!) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < prevMidLen && j < nextMidLen) {
      if (prevLines[prefix + i] === nextLines[prefix + j]) {
        ops.push({ kind: "same", prevIdx: prefix + i, nextIdx: prefix + j });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: "del", prevIdx: prefix + i, line: prevLines[prefix + i]! });
        i++;
      } else {
        ops.push({ kind: "add", nextIdx: prefix + j, line: nextLines[prefix + j]! });
        j++;
      }
    }
    while (i < prevMidLen) {
      ops.push({ kind: "del", prevIdx: prefix + i, line: prevLines[prefix + i]! });
      i++;
    }
    while (j < nextMidLen) {
      ops.push({ kind: "add", nextIdx: prefix + j, line: nextLines[prefix + j]! });
      j++;
    }
  }

  const prevHeadings = buildHeadingIndex(prevLines);
  const nextHeadings = buildHeadingIndex(nextLines);
  const out: string[] = [];
  let lastEmittedSubheading: string | null = null;
  let hasChangedLine = false;

  for (const op of ops) {
    if (op.kind === "same") continue;
    const trimmed = op.line.trim();
    if (!trimmed) continue;
    hasChangedLine = true;
    const subheading =
      op.kind === "add" ? nextHeadings[op.nextIdx] ?? null : prevHeadings[op.prevIdx] ?? null;
    if (subheading && subheading !== lastEmittedSubheading) {
      if (out.length > 0) out.push("");
      out.push(`[${subheading}]`);
      lastEmittedSubheading = subheading;
    } else if (!subheading && MARKDOWN_SUBHEADING_RE.test(trimmed)) {
      lastEmittedSubheading = trimmed;
    }
    out.push(`${op.kind === "add" ? "+" : "-"}${op.line}`);
  }

  if (!hasChangedLine) return null;
  const rendered = out.join("\n").trim();
  if (!rendered) return null;
  if (rendered.length >= nextNorm.length * LINE_DELTA_MAX_RATIO) return null;
  return rendered;
}

function contextFingerprint(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const NOTES_INDEX_PATH_RE = /(?:^|\/)notes\/index\.md$/i;

function normalizeComparablePath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  // Both `edit` and `write` write in place (`fs.writeFileSync`), which follows
  // existing leaf symlinks to their target. Fall back to parent realpath when
  // the file does not exist yet (e.g., initial `write` creating notes/index.md).
  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function isSucceededToolOutcome(out: { isError?: boolean; result?: unknown }): boolean {
  if (out.isError) return false;
  const res = out.result;
  if (res && typeof res === "object" && !Array.isArray(res) && typeof (res as { error?: unknown }).error === "string") {
    return false;
  }
  return true;
}

interface NotesEditItem {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

type NotesMutationOp =
  | { kind: "write"; content: string }
  | { kind: "edit"; rawPath: string; edits: readonly NotesEditItem[] };

const NOTES_INDEX_MARKER = "index.md as it is now:\n";
const NOTES_CUT_MARKER = "\n[Cut at ";

function readRawNotesFile(rawPath: string): string | null {
  try {
    return fs.readFileSync(rawPath, "utf8");
  } catch {
    return null;
  }
}

function applyNotesEdits(
  haystack: string,
  edits: readonly NotesEditItem[]
): string | null {
  try {
    return applyFileEdits(haystack, edits, { batch: edits.length > 1 }).updated;
  } catch {
    return null;
  }
}

function parseNotesEditArgs(args: Record<string, unknown>): NotesEditItem[] | null {
  const hasTopLevelEdit =
    (typeof args.oldString === "string" && args.oldString.length > 0) ||
    (typeof args.newString === "string" && args.newString.length > 0) ||
    args.replaceAll === true;

  if ("edits" in args && args.edits !== undefined && args.edits !== null) {
    if (!Array.isArray(args.edits)) return null;
    if (args.edits.length > 0) {
      if (
        hasTopLevelEdit ||
        (args.oldString !== undefined && args.oldString !== null && args.oldString !== "") ||
        (args.newString !== undefined && args.newString !== null && args.newString !== "") ||
        (args.replaceAll !== undefined && args.replaceAll !== null && args.replaceAll !== false)
      ) {
        return null;
      }
      const items: NotesEditItem[] = [];
      for (const raw of args.edits) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const item = raw as Record<string, unknown>;
        if (
          typeof item.oldString !== "string" ||
          item.oldString.length === 0 ||
          typeof item.newString !== "string" ||
          (item.replaceAll !== undefined && item.replaceAll !== null && typeof item.replaceAll !== "boolean")
        ) {
          return null;
        }
        items.push({
          oldString: item.oldString,
          newString: item.newString,
          replaceAll: item.replaceAll === true
        });
      }
      return items;
    }
    if (!hasTopLevelEdit) return null;
  }
  if (
    typeof args.oldString === "string" &&
    args.oldString.length > 0 &&
    typeof args.newString === "string" &&
    (args.replaceAll === undefined || args.replaceAll === null || typeof args.replaceAll === "boolean")
  ) {
    return [
      {
        oldString: args.oldString,
        newString: args.newString,
        replaceAll: args.replaceAll === true
      }
    ];
  }
  return null;
}

/** Derives the exact `notes` post-state attributable solely to the agent's
 *  `edit` or `write` operation, excluding any concurrent external filesystem
 *  writes to `notes/index.md` that landed between `pre` and `post`. For file
 *  edits, applies the replacement to the raw `index.md` snapshot before
 *  Markdown heading demotion so fenced vs unfenced occurrences match the file
 *  on disk exactly. Returns `null` when the operation cannot be deterministically
 *  attributed so external edits are never silently absorbed. */
function deriveAttributableNotesPost(
  pre: ReadonlyMap<string, SectionSnapshot>,
  post: ReadonlyMap<string, SectionSnapshot>,
  op: NotesMutationOp,
  preRawNotes: string | null
): Map<string, SectionSnapshot> | null {
  const preNotes = pre.get("notes") ?? null;
  const postNotes = post.get("notes") ?? null;
  const heading = postNotes?.heading ?? preNotes?.heading ?? "## Your notes";
  const refBody = preNotes?.body ?? postNotes?.body ?? "";
  const markerIdx = refBody.indexOf(NOTES_INDEX_MARKER);
  const templatePrefix = markerIdx !== -1 ? refBody.slice(0, markerIdx + NOTES_INDEX_MARKER.length) : null;

  let nextBody: string | null;
  if (op.kind === "write") {
    const rendered = renderNotesIndex(op.content);
    if (templatePrefix !== null) {
      nextBody = `${templatePrefix}${rendered}`;
    } else {
      nextBody = op.content.trim() ? rendered : null;
    }
  } else if (preRawNotes !== null) {
    // Verify the raw file read matches the rendered `pre` snapshot so an
    // external edit arriving between `snapshotSections()` and `readRawNotesFile()`
    // is never misattributed to the agent's edit.
    const expectedPreContent = templatePrefix !== null
      ? renderNotesIndex(preRawNotes)
      : (preRawNotes.trim() ? renderNotesIndex(preRawNotes) : null);
    const actualPreContent = preNotes
      ? (templatePrefix !== null ? preNotes.body.slice(templatePrefix.length) : preNotes.body)
      : null;
    if (expectedPreContent !== actualPreContent) return null;

    // Exact raw-file path: apply the replacement identically to `edit-file.ts`
    // before rendering, so `replaceAll` across fenced + unfenced headings,
    // multi-hunk batches, and fence boundary edits always match what the tool wrote.
    const replacedRaw = applyNotesEdits(preRawNotes, op.edits);
    if (replacedRaw === null) return null;
    const rendered = renderNotesIndex(replacedRaw);
    if (templatePrefix !== null) {
      nextBody = `${templatePrefix}${rendered}`;
    } else {
      nextBody = replacedRaw.trim() ? rendered : null;
    }
  } else {
    if (!preNotes) return null;
    if (preNotes.body.includes(NOTES_CUT_MARKER) || postNotes?.body.includes(NOTES_CUT_MARKER)) {
      return null;
    }
    const preContent = templatePrefix !== null ? preNotes.body.slice(templatePrefix.length) : preNotes.body;
    const resolvedEdits: NotesEditItem[] = [];
    for (const item of op.edits) {
      const oldNorm = item.oldString.replace(/\r\n/g, "\n");
      const newNorm = item.newString.replace(/\r\n/g, "\n");
      const demotedOld = demoteMarkdownHeadings(oldNorm);
      const demotedNew = demoteMarkdownHeadings(newNorm);
      // Without the raw file, decline `replaceAll` when the needle changes under
      // heading demotion and also appears raw (e.g. inside a fenced code block).
      if (item.replaceAll && demotedOld !== oldNorm && preContent.includes(oldNorm) && preContent.includes(demotedOld)) {
        return null;
      }
      const countInPre = (needle: string): number => {
        let count = 0;
        let idx = 0;
        while ((idx = preContent.indexOf(needle, idx)) !== -1) {
          count++;
          idx += needle.length;
          if (!item.replaceAll && count > 1) break;
        }
        return count;
      };
      const demotedCount = countInPre(demotedOld);
      if (demotedCount > 0 && (item.replaceAll || demotedCount === 1)) {
        resolvedEdits.push({ oldString: demotedOld, newString: demotedNew, replaceAll: item.replaceAll });
      } else if (demotedOld !== oldNorm) {
        const rawCount = countInPre(oldNorm);
        if (rawCount > 0 && (item.replaceAll || rawCount === 1)) {
          // Fallback for edits inside fenced code blocks where headings were not demoted.
          resolvedEdits.push({ oldString: oldNorm, newString: newNorm, replaceAll: item.replaceAll });
        } else {
          return null;
        }
      } else {
        return null;
      }
    }
    const replaced = applyNotesEdits(preContent, resolvedEdits);
    if (replaced === null) return null;
    const trimmed = replaced.trim();
    if (templatePrefix !== null) {
      nextBody = `${templatePrefix}${trimmed ? trimmed : "(empty)"}`;
    } else {
      nextBody = trimmed || null;
    }
    if (nextBody && nextBody.includes(NOTES_CUT_MARKER)) return null;
  }

  const out = new Map(post);
  if (nextBody === null) {
    out.delete("notes");
  } else {
    out.set("notes", { heading, body: nextBody });
  }
  return out;
}

type QuestionMutationOp = "ask" | "withdraw";

/** Derives the attributable `questions` (personal) or `open-questions` (manager)
 *  post-state directly from the succeeded `questions` tool result. `AgentStore.openQuestions()`
 *  reads persisted tool-result messages appended AFTER `dispatcher.dispatch()` returns,
 *  so a post-call `snapshotSections()` inside `observeToolCall()` would still see `pre`. */
function deriveAttributableQuestionsPost(
  pre: ReadonlyMap<string, SectionSnapshot>,
  result: unknown,
  scope: string | null,
  op: QuestionMutationOp
): { key: "questions" | "open-questions"; questionId: string; heading: string; line?: string; post: Map<string, SectionSnapshot> } | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const obj = result as Record<string, unknown>;
  const key = scope === "personal" ? "questions" : scope === "manager" ? "open-questions" : null;
  if (!key) return null;
  const defaultHeading = key === "questions" ? "## What you asked the user" : "## Your open questions";
  const preSection = pre.get(key) ?? null;
  const existingLines = preSection?.body ? preSection.body.split("\n") : [];

  if (op === "ask") {
    if (obj.asked !== true) return null;
    const questionId = typeof obj.questionId === "string" ? obj.questionId.trim() : "";
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    if (!questionId || !question) return null;
    const prefix = key === "questions" ? `- ${questionId} · ` : `[${questionId}] `;
    if (existingLines.some((line) => line.startsWith(prefix))) return null;
    const line = key === "questions"
      ? `- ${questionId} · ${questionInOneLine(question)}`
      : `[${questionId}] ${oneLine(question)}`;
    const heading = preSection?.heading ?? defaultHeading;
    const post = new Map(pre);
    post.set(key, {
      heading,
      body: [...existingLines, line].join("\n")
    });
    return { key, questionId, heading, line, post };
  }

  if (obj.withdrawn !== true) return null;
  const questionId = typeof obj.questionId === "string" ? obj.questionId.trim() : "";
  if (!questionId || !preSection) return null;
  const prefix = key === "questions" ? `- ${questionId} · ` : `[${questionId}] `;
  const remaining = existingLines.filter((line) => !line.startsWith(prefix));
  if (remaining.length === existingLines.length) return null;
  const post = new Map(pre);
  if (remaining.length === 0) {
    post.delete(key);
  } else {
    post.set(key, { heading: preSection.heading, body: remaining.join("\n") });
  }
  return { key, questionId, heading: preSection.heading, post };
}

/** Identifies dynamic `<runtime_state>` section keys mutated by a single tool
 *  call. When `notesIndexPath` is supplied (including `null` for threads
 *  without notes), `edit`/`write` only matches that exact owning `notes/index.md`
 *  path. Shell commands are never heuristically classified as notes writes. */
export function selfWrittenSectionKeysForCall(
  rawCall: { toolName: string; args: unknown },
  opts: { notesIndexPath?: string | null } = {}
): { keys: Set<string>; fullOverwrite: boolean; notesOp?: NotesMutationOp; questionOp?: QuestionMutationOp } {
  const call = unwrapDeferredToolCall(rawCall);
  const keys = new Set<string>();
  let fullOverwrite = false;
  let notesOp: NotesMutationOp | undefined;
  const args = call.args && typeof call.args === "object" && !Array.isArray(call.args)
    ? call.args as Record<string, unknown>
    : null;
  if (!args) return { keys, fullOverwrite };

  if (call.toolName === "edit" || call.toolName === "write") {
    const rawPath = typeof args.path === "string"
      ? args.path
      : typeof args.file_path === "string"
        ? args.file_path
        : null;
    if (rawPath && rawPath.length > 0) {
      const pathMatches = opts.notesIndexPath !== undefined
        ? opts.notesIndexPath !== null && normalizeComparablePath(rawPath) === normalizeComparablePath(opts.notesIndexPath)
        : (() => {
            const normalized = rawPath.replace(/\\/g, "/");
            return normalized === "index.md" || NOTES_INDEX_PATH_RE.test(normalized);
          })();
      if (pathMatches) {
        if (call.toolName === "write" && typeof args.content === "string") {
          keys.add("notes");
          fullOverwrite = true;
          notesOp = { kind: "write", content: args.content };
        } else if (call.toolName === "edit") {
          const edits = parseNotesEditArgs(args);
          if (edits) {
            keys.add("notes");
            notesOp = { kind: "edit", rawPath, edits };
          }
        }
      }
    }
    return { keys, fullOverwrite, ...(notesOp ? { notesOp } : {}) };
  }

  if (call.toolName === "task_board") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action && action !== "list" && action !== "read") {
      keys.add("tasks");
    }
    return { keys, fullOverwrite };
  }

  if (call.toolName === "threads") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "send") {
      keys.add("threads");
      keys.add("waits");
      if (typeof args.taskId === "string" && args.taskId.trim().length > 0) {
        keys.add("tasks");
      }
    } else if (action === "await_stop") {
      keys.add("waits");
    } else if (action === "rename" || action === "set_long_lived") {
      // Exclude async `archive`: worker git/cleanup checks await while other
      // threads can change state, so classifying `threads` as self-written
      // would absorb unrelated thread transitions into the baseline.
      keys.add("threads");
    }
    return { keys, fullOverwrite };
  }

  if (call.toolName === "questions") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "ask" || action === "withdraw") {
      keys.add("questions");
      keys.add("open-questions");
      return { keys, fullOverwrite, questionOp: action };
    }
    return { keys, fullOverwrite };
  }

  if (call.toolName === "sticky_notes") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "add" || action === "update" || action === "remove") {
      keys.add("sticky-notes");
    }
    return { keys, fullOverwrite };
  }

  if (call.toolName === "calendar") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "add" || action === "update" || action === "remove") {
      keys.add("calendar");
    }
    return { keys, fullOverwrite };
  }

  return { keys, fullOverwrite };
}

interface PivotEditRegion {
  start: number;
  end: number;
  lines: string[];
}

function computePivotEditRegions(pivot: readonly string[], target: readonly string[]): PivotEditRegion[] | null {
  let prefix = 0;
  const minLen = Math.min(pivot.length, target.length);
  while (prefix < minLen && pivot[prefix] === target[prefix]) prefix++;
  let pEnd = pivot.length - 1;
  let tEnd = target.length - 1;
  while (pEnd >= prefix && tEnd >= prefix && pivot[pEnd] === target[tEnd]) {
    pEnd--;
    tEnd--;
  }
  const pMid = pEnd - prefix + 1;
  const tMid = tEnd - prefix + 1;
  if (pMid <= 0 && tMid <= 0) return [];
  if (pMid * tMid > LINE_DELTA_MAX_DP_CELLS) return null;

  const regions: PivotEditRegion[] = [];
  if (pMid === 0) {
    regions.push({ start: prefix, end: prefix, lines: target.slice(prefix, prefix + tMid) });
    return regions;
  }
  if (tMid === 0) {
    regions.push({ start: prefix, end: prefix + pMid, lines: [] });
    return regions;
  }

  const stride = tMid + 1;
  const dp = new Uint32Array((pMid + 1) * stride);
  for (let i = pMid - 1; i >= 0; i--) {
    const a = pivot[prefix + i]!;
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = tMid - 1; j >= 0; j--) {
      if (a === target[prefix + j]!) {
        dp[row + j] = dp[nextRow + j + 1]! + 1;
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  let open: PivotEditRegion | null = null;
  const flush = () => {
    if (open) {
      regions.push(open);
      open = null;
    }
  };
  while (i < pMid && j < tMid) {
    if (pivot[prefix + i] === target[prefix + j]) {
      flush();
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      if (!open) open = { start: prefix + i, end: prefix + i + 1, lines: [] };
      else open.end = prefix + i + 1;
      i++;
    } else {
      if (!open) open = { start: prefix + i, end: prefix + i, lines: [target[prefix + j]!] };
      else open.lines.push(target[prefix + j]!);
      j++;
    }
  }
  while (i < pMid) {
    if (!open) open = { start: prefix + i, end: prefix + i + 1, lines: [] };
    else open.end = prefix + i + 1;
    i++;
  }
  while (j < tMid) {
    if (!open) open = { start: prefix + i, end: prefix + i, lines: [target[prefix + j]!] };
    else open.lines.push(target[prefix + j]!);
    j++;
  }
  flush();
  return regions;
}

function regionsConflict(a: PivotEditRegion, b: PivotEditRegion): boolean {
  const aIns = a.start === a.end;
  const bIns = b.start === b.end;
  if (aIns && bIns) return a.start === b.start;
  if (aIns) return b.start < a.start && a.start < b.end;
  if (bIns) return a.start < b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function mergeThreeWayLines(
  pivot: readonly string[],
  branchA: readonly string[],
  branchB: readonly string[]
): string[] | null {
  const regionsA = computePivotEditRegions(pivot, branchA);
  const regionsB = computePivotEditRegions(pivot, branchB);
  if (regionsA === null || regionsB === null) return null;

  const out: string[] = [];
  let pos = 0;
  let ia = 0;
  let ib = 0;

  while (ia < regionsA.length || ib < regionsB.length) {
    const ra = ia < regionsA.length ? regionsA[ia]! : null;
    const rb = ib < regionsB.length ? regionsB[ib]! : null;

    if (ra && rb && regionsConflict(ra, rb)) {
      if (ra.start === rb.start && ra.end === rb.end && arraysEqual(ra.lines, rb.lines)) {
        for (; pos < ra.start; pos++) out.push(pivot[pos]!);
        out.push(...ra.lines);
        pos = ra.end;
        ia++;
        ib++;
        continue;
      }
      return null;
    }

    const pickA = ra !== null && (
      rb === null ||
      ra.start < rb.start ||
      (ra.start === rb.start && ra.end <= rb.end)
    );
    const chosen = pickA ? ra! : rb!;
    for (; pos < chosen.start; pos++) out.push(pivot[pos]!);
    out.push(...chosen.lines);
    pos = chosen.end;
    if (pickA) ia++;
    else ib++;
  }

  for (; pos < pivot.length; pos++) out.push(pivot[pos]!);
  return out;
}

function normalizeSectionBody(body: string | null): string | null {
  if (body === null) return null;
  const norm = body.replace(/\r\n/g, "\n").trim();
  return norm || null;
}

/** Applies only the `(pre -> post)` delta caused by one succeeded self-write
 *  tool call onto `base` (what the agent last knew). Concurrent external edits
 *  present in `pre` stay unabsorbed so the next wake still surfaces them.
 *  Returns `{ ok: false }` on overlapping conflicts so external edits are
 *  never silently swallowed. */
export function applySelfWritePatch(
  base: string | null,
  pre: string | null,
  post: string | null,
  fullOverwrite = false
): { ok: true; value: string | null } | { ok: false } {
  const baseNorm = normalizeSectionBody(base);
  const preNorm = normalizeSectionBody(pre);
  const postNorm = normalizeSectionBody(post);

  if (preNorm === postNorm) return { ok: true, value: baseNorm };
  if (fullOverwrite) return { ok: true, value: postNorm };
  if (baseNorm === preNorm) return { ok: true, value: postNorm };

  const pivotLines = preNorm ? preNorm.split("\n") : [];
  const baseLines = baseNorm ? baseNorm.split("\n") : [];
  const postLines = postNorm ? postNorm.split("\n") : [];
  const merged = mergeThreeWayLines(pivotLines, baseLines, postLines);
  if (merged === null) return { ok: false };
  return { ok: true, value: normalizeSectionBody(merged.join("\n")) };
}

function applySelfWriteEvents(
  prevHashes: Readonly<Record<string, string>>,
  prevHeadings: Readonly<Record<string, string>>,
  baseBodies: ReadonlyMap<string, string>,
  existingOverrides: ReadonlyMap<string, RuntimeSectionBaselineEntry>,
  events: readonly SelfWriteEvent[]
): Map<string, RuntimeSectionBaselineEntry> {
  const overrides = new Map<string, RuntimeSectionBaselineEntry>(existingOverrides);

  const currentFor = (key: string): { heading: string; body: string | null } => {
    const over = overrides.get(key);
    if (over) return { heading: over.heading, body: over.body };
    const body = baseBodies.get(key) ?? null;
    return { heading: prevHeadings[key] ?? "", body };
  };

  for (const event of events) {
    for (const key of event.keys) {
      const preSnap = event.pre.get(key) ?? null;
      const postSnap = event.post.get(key) ?? null;
      if (preSnap === null && postSnap === null) continue;
      const cur = currentFor(key);
      const patched = applySelfWritePatch(
        cur.body,
        preSnap?.body ?? null,
        postSnap?.body ?? null,
        event.fullOverwrite
      );
      if (!patched.ok) continue;

      const heading = postSnap?.heading ?? preSnap?.heading ?? cur.heading;
      const baseHash = prevHashes[key] ?? null;
      if (patched.value === null) {
        if (baseHash === null) {
          overrides.delete(key);
        } else {
          overrides.set(key, { key, heading, body: null, hash: null });
        }
      } else {
        const nextHash = sha256(`${heading}\n${contextFingerprint(patched.value)}`);
        if (nextHash === baseHash) {
          overrides.delete(key);
        } else {
          overrides.set(key, { key, heading, body: patched.value, hash: nextHash });
        }
      }
    }
  }

  return overrides;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
