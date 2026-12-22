import { countsAgainstModel, errorMessage, isAnsweredLlmError, isQuotaLlmError } from "./retry-policy.js";

/** Counted failures of one model, with no success between them, that pause it. */
export const PAUSE_AFTER_FAILURES = 3;
/** How far back those failures may lie. */
export const PAUSE_FAILURE_WINDOW_MS = 15 * 60_000;
/** The first pause; a failed check scales it by PAUSE_BACKOFF_MULTIPLIER (10m → 30m → 60m). */
export const FIRST_PAUSE_MS = 10 * 60_000;
export const PAUSE_BACKOFF_MULTIPLIER = 3;
export const LONGEST_PAUSE_MS = 60 * 60_000;
/** Hard ceiling for explicit/quota-driven pauses (60 min) so accounts that
 *  reset or top up early are never locked out for days. */
export const MAX_EXPLICIT_PAUSE_MS = 60 * 60_000;
/** Minimum explicit pause duration (1 min) to avoid tight retry loops. */
export const MIN_EXPLICIT_PAUSE_MS = 60_000;
/** If a model fails again within this window after returning from a pause,
 *  escalate its next cooldown instead of resetting back to 5 min. */
export const FLAP_WINDOW_MS = 15 * 60_000;

/** How an attempt on a model ended (`answered`: provider answered about the
 *  request itself, so it does not count against the model and settles a check). */
export type AttemptEnd = "succeeded" | "aborted" | "answered" | { error: unknown };

/** Why a model was paused: `quota` pauses are eligible for zero-token
 *  read-only quota/balance probing so recovered accounts unlock early. */
export type PauseKind = "quota" | "other";

export interface PausedModelEntry {
  ref: string;
  until: number;
  kind: PauseKind;
  pausedAt: number | null;
  reason: string | null;
  quotaGuarded?: boolean;
}

export interface ModelPauseSnapshotEntry {
  ref: string;
  status: "paused" | "checking" | "degraded";
  kind: PauseKind;
  until: number | null;
  pausedAt: number | null;
  reason: string | null;
  failureCount: number;
  failureThreshold: number;
  quotaGuarded?: boolean;
}

export type ModelPauseEventType = "paused" | "extended" | "recovered" | "resumed";
export type ModelPauseEventSource =
  | "failures"
  | "explicit"
  | "check_failed"
  | "check_passed"
  | "quota_probe"
  | "quota_guard"
  | "manual"
  | "thread_switch"
  | "settings_saved";

export interface ModelPauseEvent {
  type: ModelPauseEventType;
  ref: string;
  kind: PauseKind;
  source: ModelPauseEventSource;
  durationMs: number | null;
  until: number | null;
  reason: string | null;
}

export interface ModelFallbackEvent {
  fromRef: string;
  toRef: string;
  reason: string;
  scopeType?: string;
  scopeId?: string;
  scopeLabel?: string;
}

function compactPauseReason(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > 140 ? `${cleaned.slice(0, 137)}…` : cleaned;
}

/** What `begin` hands the attempt that checks a model: only that attempt's
 *  end settles the check. */
export interface CheckTicket { readonly ref: string }

interface ModelState {
  /** Counted failures since the last success, oldest first. */
  failures: number[];
  /** The end of its pause, while one is on (or is being checked). */
  until: number | null;
  /** When the current pause was entered or extended. */
  pausedAt: number | null;
  /** Whether the active pause is quota/credit-driven (`quota`) or an outage/other pause. */
  kind: PauseKind;
  /** Short human-readable reason for the active pause or recent failures. */
  reason: string | null;
  /** The pause the next failed check sets. */
  length: number;
  /** Upper bound for doubling this pause on failed checks (`LONGEST_PAUSE_MS`
   *  for automatic 3-failure pauses, `MAX_EXPLICIT_PAUSE_MS` for explicit pauses). */
  maxLength: number;
  /** The attempt checking it now, if one is. */
  check: CheckTicket | null;
  /** Timestamp when this model last recovered from a pause; used by explicit
   *  `pause()` calls to detect rapid flapping and escalate the next cooldown. */
  lastReturnedAt: number | null;
  /** Cooldown length from the most recent pause before recovery. */
  lastPauseLength: number;
}

interface QuotaGuardState {
  /** Expected reset timestamp when known; null if the provider reports no reset time. */
  until: number | null;
  /** When the quota guard became active. */
  pausedAt: number;
  /** Short human-readable explanation (e.g. "Weekly limit 14% < 20% (account default)"). */
  reason: string;
}

/**
 * Which models are paused: one that keeps failing on its provider's side is
 * skipped for a while, so its chain's next model serves at once instead of
 * each call waiting out the same failure. Keyed by `provider/model` as
 * Settings names it, for every route and thread; in memory, so a restart
 * starts clean. When a pause ends, one attempt checks the model: answered, it
 * is back; failed again, the pause doubles up to the longest.
 *
 * The candidate loop (run-candidates.ts) asks it which models to skip and
 * tells it how each attempt ended.
 */
export class ModelPauses {
  private readonly models = new Map<string, ModelState>();
  private readonly quotaGuards = new Map<string, QuotaGuardState>();
  private readonly pausedListeners = new Set<(ref: string, kind: PauseKind) => void>();
  private readonly clearedListeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: ModelPauseEvent) => void>();
  private readonly availabilityListeners = new Set<(ref: string) => void>();
  private readonly fallbackListeners = new Set<(event: ModelFallbackEvent) => void>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(opts: { now?: () => number; log?: (line: string) => void } = {}) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** Subscribes to newly entered or extended pauses; returns an unsubscribe fn. */
  onPaused(listener: (ref: string, kind: PauseKind) => void): () => void {
    this.pausedListeners.add(listener);
    return () => {
      this.pausedListeners.delete(listener);
    };
  }

  /** Subscribes to `clear()` resets; returns an unsubscribe fn. */
  onCleared(listener: () => void): () => void {
    this.clearedListeners.add(listener);
    return () => {
      this.clearedListeners.delete(listener);
    };
  }

  /** Subscribes to all pause/extend/recover/resume lifecycle transitions. */
  onEvent(listener: (event: ModelPauseEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  /** Subscribes to any availability transition (pause/extend/recover/resume,
   *  quota guard changes, and trial-check start/abort) without recording
   *  non-lifecycle transitions in failover history. */
  onAvailabilityChanged(listener: (ref: string) => void): () => void {
    this.availabilityListeners.add(listener);
    return () => {
      this.availabilityListeners.delete(listener);
    };
  }

  /** Subscribes to native multi-candidate fallback transitions reported by `runLlmCandidates`. */
  onFallback(listener: (event: ModelFallbackEvent) => void): () => void {
    this.fallbackListeners.add(listener);
    return () => {
      this.fallbackListeners.delete(listener);
    };
  }

  /** Reports a runtime fallback from `fromRef` to `toRef` after an attempted failure. */
  noteFallback(event: ModelFallbackEvent): void {
    const normalized: ModelFallbackEvent = {
      ...event,
      reason: compactPauseReason(event.reason) ?? "provider error"
    };
    for (const listener of this.fallbackListeners) {
      try {
        listener(normalized);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  /** Every model currently paused ahead of `now` (including quota-guarded models). */
  pausedEntries(): PausedModelEntry[] {
    const now = this.now();
    const byRef = new Map<string, PausedModelEntry>();
    for (const [ref, state] of this.models) {
      if (state.until !== null && now < state.until) {
        byRef.set(ref, {
          ref,
          until: state.until,
          kind: state.kind,
          pausedAt: state.pausedAt,
          reason: state.reason
        });
      }
    }
    for (const [ref, guard] of this.quotaGuards) {
      const guardUntil = guard.until !== null && guard.until > now ? guard.until : now + FIRST_PAUSE_MS;
      const existing = byRef.get(ref);
      if (existing) {
        existing.until = Math.max(existing.until, guardUntil);
        existing.quotaGuarded = true;
      } else {
        byRef.set(ref, {
          ref,
          until: guardUntil,
          kind: "quota",
          pausedAt: guard.pausedAt,
          reason: guard.reason,
          quotaGuarded: true
        });
      }
    }
    return [...byRef.values()];
  }

  /** Live snapshot of all models currently paused, quota-guarded, checking recovery,
   *  or holding recent counted failures inside the failure window. */
  snapshot(): ModelPauseSnapshotEntry[] {
    const now = this.now();
    const out: ModelPauseSnapshotEntry[] = [];
    const seen = new Set<string>();
    for (const [ref, guard] of this.quotaGuards) {
      seen.add(ref);
      const state = this.models.get(ref);
      const hasOutage = state && state.until !== null && now < state.until && state.kind !== "quota";
      const guardUntil = guard.until !== null && guard.until > now ? guard.until : null;
      out.push({
        ref,
        status: "paused",
        kind: hasOutage ? state.kind : "quota",
        until: hasOutage
          ? (guardUntil !== null ? Math.max(state.until!, guardUntil) : state.until)
          : guardUntil,
        pausedAt: hasOutage ? state.pausedAt : guard.pausedAt,
        reason: hasOutage ? (state.reason ?? guard.reason) : guard.reason,
        failureCount: 0,
        failureThreshold: PAUSE_AFTER_FAILURES,
        quotaGuarded: true
      });
    }
    for (const [ref, state] of this.models) {
      if (seen.has(ref)) continue;
      if (state.check !== null) {
        out.push({
          ref,
          status: "checking",
          kind: state.kind,
          until: state.until,
          pausedAt: state.pausedAt,
          reason: state.reason,
          failureCount: 0,
          failureThreshold: PAUSE_AFTER_FAILURES
        });
        continue;
      }
      if (state.until !== null && now < state.until) {
        out.push({
          ref,
          status: "paused",
          kind: state.kind,
          until: state.until,
          pausedAt: state.pausedAt,
          reason: state.reason,
          failureCount: 0,
          failureThreshold: PAUSE_AFTER_FAILURES
        });
        continue;
      }
      const recent = state.failures.filter((at) => now - at <= PAUSE_FAILURE_WINDOW_MS);
      if (recent.length > 0) {
        out.push({
          ref,
          status: "degraded",
          kind: state.kind,
          until: null,
          pausedAt: null,
          reason: state.reason,
          failureCount: recent.length,
          failureThreshold: PAUSE_AFTER_FAILURES
        });
      }
    }
    return out;
  }

  /** The end of its pause while it is paused, quota-guarded, or its check is in flight; null when it may be called. */
  blockedUntil(ref: string): number | null {
    const now = this.now();
    const state = this.models.get(ref);
    const modelUntil =
      state && state.until !== null && (state.check !== null || now < state.until)
        ? state.until
        : null;
    const guard = this.quotaGuards.get(ref);
    const guardUntil = guard
      ? (guard.until !== null && guard.until > now ? guard.until : now + FIRST_PAUSE_MS)
      : null;
    if (modelUntil !== null && guardUntil !== null) return Math.max(modelUntil, guardUntil);
    return modelUntil ?? guardUntil;
  }

  /** The end of its pause while that is still ahead: what is shown. */
  pausedUntil(ref: string): number | null {
    const until = this.blockedUntil(ref);
    return until !== null && this.now() < until ? until : null;
  }

  /** An attempt on the model starts. Its ticket when it is the model's check
   *  (its pause is over and no other attempt is checking it); null otherwise.
   *  Quota-guarded models never run trial checks — they recover only when a
   *  fresh quota reading reaches the configured threshold. */
  begin(ref: string): CheckTicket | null {
    if (this.quotaGuards.has(ref)) return null;
    const state = this.models.get(ref);
    if (!state || state.until === null || state.check !== null || this.now() < state.until) return null;
    state.check = { ref };
    this.log(`model check: ${ref}`);
    this.notifyAvailabilityChanged(ref);
    return state.check;
  }

  /** How an attempt on the model ended; `ticket` is what `begin` answered. */
  end(ref: string, ticket: CheckTicket | null, how: AttemptEnd): void {
    const state = this.stateOf(ref);
    // Only the check the record holds settles it: one begun before every
    // pause was cleared ends as an ordinary attempt.
    const check = ticket !== null && state.check === ticket;
    if (how === "aborted") {
      // Says nothing of the model; a stopped check frees the check.
      if (check) {
        state.check = null;
        this.notifyAvailabilityChanged(ref);
      }
      return;
    }
    if (how === "answered") {
      // Provider answered about the request itself: never counts against the
      // model, and settles a recovery check as healthy.
      if (check) {
        state.check = null;
        this.back(ref, state);
      }
      return;
    }
    const counted = how !== "succeeded" && countsAgainstModel(how.error);
    if (check) {
      state.check = null;
      // Answered, or answered about the request itself: the provider is up.
      if (how === "succeeded" || (!counted && isAnsweredLlmError(how.error))) return this.back(ref, state);
      // A failure no rule names says nothing: the next attempt checks again.
      if (!counted) {
        this.notifyAvailabilityChanged(ref);
        return;
      }
      const now = this.now();
      state.length = Math.min(state.length * PAUSE_BACKOFF_MULTIPLIER, state.maxLength);
      state.until = now + state.length;
      state.pausedAt = now;
      state.kind = isQuotaLlmError(how.error) ? "quota" : "other";
      state.reason = compactPauseReason(errorMessage(how.error)) ?? state.reason;
      this.log(`model paused again: ${ref} for ${Math.round(state.length / 60_000)} min`);
      this.notifyPaused(ref, state.kind);
      this.emitEvent({
        type: "extended",
        ref,
        kind: state.kind,
        source: "check_failed",
        durationMs: state.length,
        until: state.until,
        reason: state.reason
      });
      return;
    }
    if (how === "succeeded") {
      state.failures = [];
      // Every model left was paused, so it was called anyway, and it answered.
      if (state.until !== null && state.check === null) this.back(ref, state);
      else state.reason = null;
      return;
    }
    if (!counted || state.until !== null) return;
    const now = this.now();
    const failureReason = compactPauseReason(errorMessage(how.error));
    if (failureReason) state.reason = failureReason;
    state.failures = [...state.failures.filter((at) => now - at <= PAUSE_FAILURE_WINDOW_MS), now];
    if (state.failures.length < PAUSE_AFTER_FAILURES) return;
    state.failures = [];
    state.until = now + state.length;
    state.pausedAt = now;
    state.kind = isQuotaLlmError(how.error) ? "quota" : "other";
    this.log(`model paused: ${ref} for ${Math.round(state.length / 60_000)} min after ${PAUSE_AFTER_FAILURES} failures`);
    this.notifyPaused(ref, state.kind);
    this.emitEvent({
      type: "paused",
      ref,
      kind: state.kind,
      source: "failures",
      durationMs: state.length,
      until: state.until,
      reason: state.reason ?? `${PAUSE_AFTER_FAILURES} consecutive failures`
    });
  }

  /** Immediately pauses `ref` for an explicit cooldown duration (clamped to
   *  [MIN_EXPLICIT_PAUSE_MS, MAX_EXPLICIT_PAUSE_MS]). Short explicit resets
   *  (< 60m) align accurately; long/multi-day resets cap at 60m. Escalates if
   *  the model recently flapped within FLAP_WINDOW_MS. Returns the pause-until ms. */
  pause(ref: string, opts: { durationMs?: number; reason?: string; escalateOnFlap?: boolean; kind?: PauseKind } = {}): number {
    const state = this.stateOf(ref);
    const now = this.now();
    const wasActive = state.until !== null && (state.check !== null || now < state.until);
    const requested = opts.durationMs ?? LONGEST_PAUSE_MS;
    let clamped = Math.min(Math.max(requested, MIN_EXPLICIT_PAUSE_MS), MAX_EXPLICIT_PAUSE_MS);
    if (
      opts.escalateOnFlap !== false &&
      (state.check !== null || (state.lastReturnedAt !== null && now - state.lastReturnedAt <= FLAP_WINDOW_MS))
    ) {
      const prevLength = state.check !== null ? state.length : state.lastPauseLength;
      clamped = Math.min(Math.max(clamped, prevLength * 2, 15 * 60_000), MAX_EXPLICIT_PAUSE_MS);
      state.lastReturnedAt = null;
    }
    state.failures = [];
    state.check = null;
    state.length = clamped;
    state.maxLength = MAX_EXPLICIT_PAUSE_MS;
    state.until = now + clamped;
    state.pausedAt = now;
    state.kind = opts.kind ?? "other";
    state.reason = compactPauseReason(opts.reason) ?? state.reason;
    const suffix = opts.reason ? ` (${opts.reason})` : "";
    this.log(`model paused: ${ref} for ${Math.round(clamped / 60_000)} min${suffix}`);
    this.notifyPaused(ref, state.kind);
    this.emitEvent({
      type: wasActive ? "extended" : "paused",
      ref,
      kind: state.kind,
      source: "explicit",
      durationMs: clamped,
      until: state.until,
      reason: state.reason
    });
    return state.until;
  }

  /** Sets or updates a declarative low-quota guard on `ref`. Does not fire
   *  `onPaused` (the triggering quota snapshot was just read) and updates
   *  metadata silently when already guarded so periodic polls do not spam
   *  duplicate failover events. Returns true when entering guard state. */
  setQuotaGuard(ref: string, opts: { until: number | null; reason: string }): boolean {
    const now = this.now();
    const reason = compactPauseReason(opts.reason) ?? "quota below threshold";
    const until = opts.until !== null && Number.isFinite(opts.until) && opts.until > now ? opts.until : null;
    const existing = this.quotaGuards.get(ref);
    if (existing) {
      existing.until = until;
      existing.reason = reason;
      return false;
    }
    this.quotaGuards.set(ref, { until, pausedAt: now, reason });
    this.log(`model quota guard: ${ref} (${reason})`);
    this.emitEvent({
      type: "paused",
      ref,
      kind: "quota",
      source: "quota_guard",
      durationMs: until !== null ? until - now : null,
      until,
      reason
    });
    return true;
  }

  /** Clears an active low-quota guard on `ref`, emitting a recovery/resumed
   *  lifecycle event. Returns true when a guard was cleared. */
  clearQuotaGuard(
    ref: string,
    opts: { source?: "quota_guard" | "settings_saved"; reason?: string } = {}
  ): boolean {
    if (!this.quotaGuards.delete(ref)) return false;
    const source = opts.source ?? "quota_guard";
    const reason = compactPauseReason(opts.reason) ?? (source === "settings_saved" ? "quota guard disabled" : "quota above threshold");
    this.log(`model quota guard cleared: ${ref} (${reason})`);
    this.emitEvent({
      type: source === "settings_saved" ? "resumed" : "recovered",
      ref,
      kind: "quota",
      source,
      durationMs: null,
      until: null,
      reason
    });
    return true;
  }

  /** All model refs currently held by a low-quota guard. */
  quotaGuardedRefs(): string[] {
    return [...this.quotaGuards.keys()];
  }

  /** Immediately clears any active pause on one model (e.g. manual user switch,
   *  provider re-login, or read-only quota refresh reporting remaining > 0). */
  clearModel(ref: string, opts: { source?: "manual" | "thread_switch"; reason?: string } = {}): boolean {
    const existing = this.models.get(ref);
    if (!existing) return false;
    const wasPaused = existing.until !== null && (existing.check !== null || this.now() < existing.until);
    const prevKind = existing.kind;
    this.models.delete(ref);
    if (wasPaused) {
      this.log(`model unlocked: ${ref}`);
      this.emitEvent({
        type: "resumed",
        ref,
        kind: prevKind,
        source: opts.source ?? "manual",
        durationMs: null,
        until: null,
        reason: compactPauseReason(opts.reason) ?? (opts.source === "thread_switch" ? "manually selected on thread" : "manually resumed")
      });
    }
    return wasPaused;
  }

  /** Immediately unlocks paused models belonging to `providerId`, optionally
   *  restricted to a specific pause kind (e.g. `"quota"`). Transitions unlocked
   *  entries through recovery so anti-flap history (`lastReturnedAt` and
   *  `lastPauseLength`) is preserved if the model fails again immediately. */
  clearProvider(
    providerId: string,
    opts: { kind?: PauseKind; source?: "quota_probe" | "manual"; reason?: string } = {}
  ): string[] {
    const prefix = `${providerId}/`;
    const unlocked: string[] = [];
    for (const [ref, state] of [...this.models.entries()]) {
      if (!ref.startsWith(prefix)) continue;
      if (state.until === null) continue;
      if (opts.kind && state.kind !== opts.kind) continue;
      const source = opts.source ?? "quota_probe";
      this.back(ref, state, "model unlocked", source, compactPauseReason(opts.reason));
      unlocked.push(ref);
    }
    return unlocked;
  }

  /** Every pause ends: Settings were saved, and the provider may be fixed. */
  clear(): void {
    const now = this.now();
    const active = [...this.models.entries()]
      .filter(([, state]) => state.until !== null && (state.check !== null || now < state.until))
      .map(([ref, state]) => ({ ref, kind: state.kind }));
    this.models.clear();
    for (const entry of active) {
      this.emitEvent({
        type: "resumed",
        ref: entry.ref,
        kind: entry.kind,
        source: "settings_saved",
        durationMs: null,
        until: null,
        reason: "settings updated"
      });
    }
    for (const listener of this.clearedListeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private notifyPaused(ref: string, kind: PauseKind): void {
    for (const listener of this.pausedListeners) {
      try {
        listener(ref, kind);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private emitEvent(event: ModelPauseEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors.
      }
    }
    this.notifyAvailabilityChanged(event.ref);
  }

  private notifyAvailabilityChanged(ref: string): void {
    for (const listener of this.availabilityListeners) {
      try {
        listener(ref);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private back(
    ref: string,
    state: ModelState,
    logVerb = "model back",
    source: ModelPauseEventSource = "check_passed",
    reason: string | null = null
  ): void {
    const now = this.now();
    const prevLength = state.length;
    const prevKind = state.kind;
    const hadPause = state.until !== null;
    this.models.set(ref, {
      failures: [],
      until: null,
      pausedAt: null,
      kind: "other",
      reason: null,
      length: FIRST_PAUSE_MS,
      maxLength: LONGEST_PAUSE_MS,
      check: null,
      lastReturnedAt: hadPause ? now : state.lastReturnedAt,
      lastPauseLength: hadPause ? prevLength : state.lastPauseLength
    });
    if (hadPause) {
      this.log(`${logVerb}: ${ref}`);
      this.emitEvent({
        type: source === "manual" ? "resumed" : "recovered",
        ref,
        kind: prevKind,
        source,
        durationMs: null,
        until: null,
        reason: reason ?? (source === "quota_probe" ? "quota restored" : "recovery check succeeded")
      });
    }
  }

  private stateOf(ref: string): ModelState {
    let state = this.models.get(ref);
    if (!state) {
      state = {
        failures: [],
        until: null,
        pausedAt: null,
        kind: "other",
        reason: null,
        length: FIRST_PAUSE_MS,
        maxLength: LONGEST_PAUSE_MS,
        check: null,
        lastReturnedAt: null,
        lastPauseLength: FIRST_PAUSE_MS
      };
      this.models.set(ref, state);
    }
    return state;
  }
}
