import type { AgentScope } from "../modules/agent/agent-store.js";
import type { ToolSet } from "ai";
import type { AgentScope as AgentToolScope } from "../modules/agent/tool-scope.js";
import type { OfferedToolSpec, RegisteredToolDefinition, ToolContext } from "../modules/agent/tool-registry.js";
import type { RuntimeContextSection } from "../modules/agent/wake-runtime-context.js";

/** What the WakeScheduler hands tool dispatchers — looks like a tiny ToolDispatcher
 *  but each scope wraps the real one to inject scope-specific ctx (e.g. the worker
 *  scope adds `worker`/`project`/`tmuxClient`/`analyzer`). */
export interface WrappedDispatcher {
  registry: {
    tools: ToolSet;
    offeredSpecs?(): OfferedToolSpec[] | null;
    readonly definitions?: RegisteredToolDefinition[];
  };
  dispatch(
    call: { toolCallId: string; toolName: string; args: unknown },
    ctx: ToolContext
  ): Promise<{ result?: unknown; isError?: boolean; error?: string }>;
}

/** Per-scope (worker / manager / future …) bundle of everything the agent
 *  runtime needs in order to talk to threads of that scope. Adding a new scope
 *  is "drop a new file under runtime/scopes/ that returns a ScopeRuntime."
 *
 *  Cross-cutting orchestration (WakeScheduler, bridges, the HTTP routes that
 *  look up the right ScopeRuntime by scope name) lives outside. */
export interface ScopeRuntime {
  scope: AgentScope;
  /** HTTP-route gate. Returns null if `scopeId` is acceptable for this scope,
   *  or an error string the route should return as a 404 body. Worker scope
   *  rejects unknown / archived worker ids; manager scope rejects non-null
   *  scope ids. */
  verifyScopeId(scopeId: string | null): string | null;
  /** Build the immutable initial system prompt for a thread in this scope.
   *  The wake loop stores the first generated value as the thread's system
   *  message and reuses it; do not include live runtime state here. */
  buildSystemPrompt(threadId: string): Promise<string> | string;
  /** Build context that should appear once at the active prompt baseline
   *  (thread start, or after compression removes the old baseline). This is
   *  the right place for capability manifests such as skills that should not
   *  repeat every step but may need to refresh after compaction. */
  buildInitialContext?(threadId: string): Promise<string | null> | string | null;
  /** Build an append-only user-role runtime context snapshot (plain Markdown
   *  for non-wake-loop consumers such as voice seeding). Never memory: that
   *  opens a window and does not change inside it. */
  buildRuntimeContext?(threadId: string): Promise<string | null> | string | null;
  /** Structured per-section runtime context for incremental `<runtime_state>`
   *  updates in WakeRuntimeContext. When implemented, wake turns read this
   *  instead of `buildRuntimeContext`. */
  buildRuntimeContextSections?(threadId: string): Promise<RuntimeContextSection[] | null> | RuntimeContextSection[] | null;
  /** The memory section of this thread's initial context. Also what voice
   *  puts in its instructions. */
  buildMemorySection?(threadId: string): string;
  /** Build the per-call tool scope object the wake-loop attaches to ctx. */
  buildToolScope(threadId: string): AgentToolScope;
  /** Tools registry + ctx-injecting dispatcher for this scope. */
  wrappedDispatcher: WrappedDispatcher;
  /** One thread's dispatcher, for a scope whose threads are not all offered
   *  the same tools (a subagent's are its parent's); the wake loop asks for
   *  it at every step. Absent: wrappedDispatcher, for every thread. */
  dispatcherForThread?(threadId: string): WrappedDispatcher;
  /** The raw ToolDefinitions backing the wrappedDispatcher's registry — exposed
   *  so non-wake-loop consumers (voice agent) can read parameters / handlers. */
  toolDefinitions: RegisteredToolDefinition[];
}
