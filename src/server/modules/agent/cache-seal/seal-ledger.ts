/**
 * Each model's cache-seal state. Active, its steps write their messages for
 * five minutes and a quiet thread is sealed for an hour. A seal that fails
 * (its write was not an hour long, it wrote its step's cached prompt again
 * instead of renewing it, it cost more than a token of output, three
 * requests failed in a row, or the next step could not read it) pauses the
 * model: its steps go back to hour-long marks, as before sealing, and one
 * seal is let through as a try — 1 h → 4 h → 24 h → daily for transient
 * faults, or 24 h → 7 d → weekly for `rewrote` (a backend capability
 * mismatch). A try resumes sealing once it passes both layers; one that is
 * excused or never judged stays open.
 *
 * A seal after hour-long marks reads them whether or not the backend renews
 * five-minute entries, so a model whose seal rewrote must prove renewal on a
 * five-minute step once a try is due. To avoid busting the prompt cache of
 * every other active thread on that model, only a single probe thread is
 * granted five-minute marks and allowed to send the renewal try; every other
 * thread stays on hour-long marks until the try passes both layers.
 *
 * Optional persistence (`SealLedgerStore`) keeps pause and failure state
 * across restarts; in-flight probe leases and spells stay in memory.
 */

export type SealFailure = "short_write" | "rewrote" | "output" | "errors" | "not_read" | "prefix_changed";

export interface SealPause {
  connection: string;
  model: string;
  failure: SealFailure;
  /** When a seal may go through again, as a try (ms since the epoch). */
  nextTryAt: number;
  /** The seal's output tokens, for an `output` failure. */
  outputTokens?: number;
}

/** Persisted per-(connection, model) state. */
export interface SealLedgerRow {
  connection: string;
  model: string;
  failures: number;
  activeSince: number;
  errorStreak: number;
  pause: { failure: SealFailure; nextTryAt: number; outputTokens?: number } | null;
  renewalToShow: boolean;
}

export interface SealLedgerStore {
  loadAll(): SealLedgerRow[];
  save(row: SealLedgerRow, now: number): void;
  remove(connection: string, model: string): void;
}

/** One seal of a model, from its start to its judgements. */
export interface SealTicket {
  readonly connection: string;
  readonly model: string;
  /** The model's state when this seal started (a pause, or a spell active):
   *  what the seal finds counts only while that state lasts. */
  readonly spell: number;
  /** The thread that started this seal, when known (used to release a renewal
   *  probe lease if the try turns out neutral, unproven, or excused). */
  readonly threadId?: string;
  layer1Passed: boolean;
}

/** After the first failure, the second, the third and every later one. */
const SEAL_RETRY_INTERVALS_MS = [3_600_000, 14_400_000, 86_400_000] as const;
/** Longer backoff for `rewrote`: a backend that does not renew 5m entries on
 *  1h writes is a capability mismatch rather than a transient glitch. */
const SEAL_REWRITE_RETRY_INTERVALS_MS = [86_400_000, 7 * 86_400_000] as const;
/** Active this long without a failure, a model's count starts again. */
const SEAL_CLEAN_RESET_MS = 86_400_000;
/** Seal requests that failed in a row before sealing pauses. */
const SEAL_ERRORS_TO_PAUSE = 3;
/** How long a single renewal probe thread holds the 5m lease while running
 *  steps and waiting to send its seal. */
const PROBE_STEP_LEASE_MS = 10 * 60_000;
/** How long the probe lease stays held after layer 1 passes, while waiting for
 *  the thread's next step within the 1 h layer-2 judgement window. */
const PROBE_LAYER2_LEASE_MS = 65 * 60_000;

interface ModelState {
  failures: number;
  activeSince: number;
  errorStreak: number;
  /** Bumped when the model pauses and when it resumes. */
  spell: number;
  pause: { failure: SealFailure; nextTryAt: number; outputTokens?: number } | null;
  /** A seal rewrote since the model last resumed: a try must show a renewal. */
  renewalToShow: boolean;
  /** Single thread allowed to use 5m marks and send the renewal try. */
  probe: { threadId: string; expiresAt: number } | null;
}

export class CacheSealLedger {
  private readonly models = new Map<string, ModelState>();

  constructor(
    private readonly now: () => number,
    private readonly store?: SealLedgerStore
  ) {
    if (store) {
      for (const row of store.loadAll()) {
        const key = `${row.connection}\0${row.model}`;
        this.models.set(key, {
          failures: row.failures,
          activeSince: row.activeSince,
          errorStreak: row.errorStreak,
          spell: 0,
          pause: row.pause ? { ...row.pause } : null,
          renewalToShow: row.renewalToShow,
          probe: null
        });
      }
    }
  }

  /** Whether steps on `(connection, model)` should write their messages for
   *  five minutes. When a `rewrote` pause's try is due, only one probe thread
   *  gets five-minute marks: pass `threadId` with `{ claim: true }` on a real
   *  wake step to claim or refresh the single probe slot; pass `{ claim: false }`
   *  to query without claiming (e.g. a warm-cache nudge matching the step);
   *  omit `threadId` for a read-only availability check. */
  shortMarks(connection: string, model: string, threadId?: string, opts?: { claim?: boolean }): boolean {
    const state = this.state(connection, model);
    if (state.pause === null) return true;
    if (!state.renewalToShow || this.now() < state.pause.nextTryAt) return false;
    this.expireProbe(state);
    if (threadId === undefined) return state.probe === null;
    const claim = opts?.claim !== false;
    if (state.probe !== null) {
      if (state.probe.threadId !== threadId) return false;
      if (claim) state.probe.expiresAt = Math.max(state.probe.expiresAt, this.now() + PROBE_STEP_LEASE_MS);
      return true;
    }
    if (!claim) return false;
    state.probe = { threadId, expiresAt: this.now() + PROBE_STEP_LEASE_MS };
    return true;
  }

  /** Claims the single renewal probe slot for `threadId` if a `rewrote` try is
   *  due and no other thread currently holds it. Returns whether `threadId`
   *  owns the probe slot. */
  claimProbeIfDue(connection: string, model: string, threadId: string): boolean {
    const state = this.state(connection, model);
    if (state.pause === null || !state.renewalToShow || this.now() < state.pause.nextTryAt) return false;
    this.expireProbe(state);
    if (state.probe !== null && state.probe.threadId !== threadId) return false;
    state.probe = {
      threadId,
      expiresAt: Math.max(state.probe?.expiresAt ?? 0, this.now() + PROBE_STEP_LEASE_MS)
    };
    return true;
  }

  /** Releases any renewal probe lease held by `threadId` (e.g. when a step was
   *  not called, compacted, archived, switched models, or declined to schedule
   *  a seal). When `keep` is given, that `(connection, model)` keeps its lease. */
  releaseProbeForThread(threadId: string, keep?: { connection: string; model: string }): void {
    const keepKey = keep ? `${keep.connection}\0${keep.model}` : null;
    for (const [key, state] of this.models) {
      if (key === keepKey) continue;
      if (state.probe?.threadId === threadId) state.probe = null;
    }
  }

  /** Whether a seal may be sent for the model now: active, or a try is due
   *  (for `rewrote` pauses, restricted to the single probe thread when
   *  `threadId` is given). */
  sealAllowed(connection: string, model: string, threadId?: string): boolean {
    const state = this.state(connection, model);
    if (state.pause === null) return true;
    if (this.now() < state.pause.nextTryAt) return false;
    if (!state.renewalToShow) return true;
    this.expireProbe(state);
    if (threadId === undefined) return state.probe === null;
    return state.probe !== null && state.probe.threadId === threadId;
  }

  /** A seal of the model starting now, or null when none is allowed. */
  startSeal(connection: string, model: string, threadId?: string): SealTicket | null {
    if (!this.sealAllowed(connection, model, threadId)) return null;
    const state = this.state(connection, model);
    if (state.pause !== null && state.renewalToShow && threadId !== undefined && state.probe?.threadId === threadId) {
      state.probe.expiresAt = Math.max(state.probe.expiresAt, this.now() + PROBE_STEP_LEASE_MS);
    }
    return {
      connection,
      model,
      spell: state.spell,
      ...(threadId !== undefined ? { threadId } : {}),
      layer1Passed: false
    };
  }

  /** Whether the seal is the try of a model whose seal rewrote: it must show
   *  that it renews five-minute entries. */
  provesRenewal(ticket: SealTicket): boolean {
    const state = this.state(ticket.connection, ticket.model);
    return state.renewalToShow && state.pause !== null && state.spell === ticket.spell;
  }

  /** What the seal's own response said (layer 1). Neutral or unproven, it
   *  neither passes nor fails (and releases the probe lease so another thread
   *  may try). */
  layer1(
    ticket: SealTicket,
    outcome: "pass" | "neutral" | "unproven" | SealFailure,
    outputTokens?: number,
    opts?: { releaseProbe?: boolean; waitForLayer2?: boolean }
  ): void {
    const state = this.state(ticket.connection, ticket.model);
    if (outcome === "neutral" || outcome === "unproven") {
      if (opts?.releaseProbe !== false && state.spell === ticket.spell && ticket.threadId !== undefined && state.probe?.threadId === ticket.threadId) {
        state.probe = null;
      }
      return;
    }
    if (outcome === "pass") {
      ticket.layer1Passed = true;
      if (opts?.waitForLayer2 !== false && state.pause !== null && state.spell === ticket.spell && ticket.threadId !== undefined && state.probe?.threadId === ticket.threadId) {
        state.probe.expiresAt = Math.max(state.probe.expiresAt, this.now() + PROBE_LAYER2_LEASE_MS);
      }
      return;
    }
    this.fail(ticket, outcome, outcome === "output" ? outputTokens : undefined);
  }

  /** What the thread's next step found of the seal (layer 2). */
  layer2(
    ticket: SealTicket,
    outcome: "pass" | "excused" | "not_read" | "prefix_changed",
    opts?: { releaseProbe?: boolean }
  ): void {
    const state = this.state(ticket.connection, ticket.model);
    if (outcome === "excused") {
      if (opts?.releaseProbe !== false && state.spell === ticket.spell && ticket.threadId !== undefined && state.probe?.threadId === ticket.threadId) {
        state.probe = null;
      }
      return;
    }
    if (outcome === "pass") {
      // The spell changes on every pause and resume: a paused model in the
      // seal's own spell was paused when it started, so the seal is its try.
      if (ticket.layer1Passed && state.pause !== null && state.spell === ticket.spell) {
        state.pause = null;
        state.renewalToShow = false;
        state.probe = null;
        state.spell += 1;
        state.activeSince = this.now();
        this.persist(ticket.connection, ticket.model, state);
      }
      return;
    }
    this.fail(ticket, outcome);
  }

  /** The seal's request failed: three in a row is a failure, and every one
   *  after that until a request succeeds. */
  sendFailed(ticket: SealTicket, opts?: { releaseProbe?: boolean }): void {
    const state = this.state(ticket.connection, ticket.model);
    if (state.spell !== ticket.spell) return;
    state.errorStreak += 1;
    if (state.errorStreak >= SEAL_ERRORS_TO_PAUSE) {
      this.fail(ticket, "errors");
      return;
    }
    if (opts?.releaseProbe !== false && ticket.threadId !== undefined && state.probe?.threadId === ticket.threadId) {
      state.probe = null;
    }
    this.persist(ticket.connection, ticket.model, state);
  }

  sendSucceeded(ticket: SealTicket): void {
    const state = this.state(ticket.connection, ticket.model);
    if (state.errorStreak !== 0) {
      state.errorStreak = 0;
      this.persist(ticket.connection, ticket.model, state);
    }
  }

  /** The paused models, for Activity's note. */
  pauses(): SealPause[] {
    const out: SealPause[] = [];
    for (const [key, state] of this.models) {
      if (!state.pause) continue;
      const [connection, model] = key.split("\0") as [string, string];
      out.push({
        connection, model, failure: state.pause.failure, nextTryAt: state.pause.nextTryAt,
        ...(state.pause.outputTokens !== undefined ? { outputTokens: state.pause.outputTokens } : {})
      });
    }
    return out;
  }

  private expireProbe(state: ModelState): void {
    if (state.probe !== null && this.now() >= state.probe.expiresAt) {
      state.probe = null;
    }
  }

  private fail(ticket: SealTicket, failure: SealFailure, outputTokens?: number): void {
    const state = this.state(ticket.connection, ticket.model);
    if (state.spell !== ticket.spell) return;
    state.failures += 1;
    state.spell += 1;
    state.probe = null;
    const intervals = failure === "rewrote" ? SEAL_REWRITE_RETRY_INTERVALS_MS : SEAL_RETRY_INTERVALS_MS;
    const interval = intervals[Math.min(state.failures, intervals.length) - 1]!;
    state.pause = { failure, nextTryAt: this.now() + interval, ...(outputTokens !== undefined ? { outputTokens } : {}) };
    if (failure === "rewrote") state.renewalToShow = true;
    this.persist(ticket.connection, ticket.model, state);
  }

  /** Drops in-memory and persisted state for connections no longer present in config. */
  pruneConnections(validConnections: ReadonlySet<string>): void {
    for (const key of [...this.models.keys()]) {
      const sep = key.indexOf("\0");
      if (sep < 0) continue;
      const connection = key.slice(0, sep);
      if (validConnections.has(connection)) continue;
      const model = key.slice(sep + 1);
      this.models.delete(key);
      this.store?.remove(connection, model);
    }
  }

  private persist(connection: string, model: string, state: ModelState): void {
    if (!this.store) return;
    if (state.pause === null && state.failures === 0 && state.errorStreak === 0 && !state.renewalToShow) {
      this.store.remove(connection, model);
      return;
    }
    this.store.save({
      connection,
      model,
      failures: state.failures,
      activeSince: state.activeSince,
      errorStreak: state.errorStreak,
      pause: state.pause ? { ...state.pause } : null,
      renewalToShow: state.renewalToShow
    }, this.now());
  }

  /** The model's state, its count reset once it has been active a day clean. */
  private state(connection: string, model: string): ModelState {
    const key = `${connection}\0${model}`;
    let state = this.models.get(key);
    if (!state) {
      state = { failures: 0, activeSince: this.now(), errorStreak: 0, spell: 0, pause: null, renewalToShow: false, probe: null };
      this.models.set(key, state);
    }
    if (state.pause === null && state.failures > 0 && this.now() - state.activeSince >= SEAL_CLEAN_RESET_MS) {
      state.failures = 0;
      this.persist(connection, model, state);
    }
    return state;
  }
}
