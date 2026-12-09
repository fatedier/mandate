import { countsAgainstModel, isAnsweredLlmError } from "./retry-policy.js";

/** Counted failures of one model, with no success between them, that pause it. */
export const PAUSE_AFTER_FAILURES = 3;
/** How far back those failures may lie. */
export const PAUSE_FAILURE_WINDOW_MS = 10 * 60_000;
/** The first pause; a failed check doubles it, up to the longest. */
export const FIRST_PAUSE_MS = 5 * 60_000;
export const LONGEST_PAUSE_MS = 30 * 60_000;

/** How an attempt on a model ended. */
export type AttemptEnd = "succeeded" | "aborted" | { error: unknown };

/** What `begin` hands the attempt that checks a model: only that attempt's
 *  end settles the check. */
export interface CheckTicket { readonly ref: string }

interface ModelState {
  /** Counted failures since the last success, oldest first. */
  failures: number[];
  /** The end of its pause, while one is on (or is being checked). */
  until: number | null;
  /** The pause the next failed check sets. */
  length: number;
  /** The attempt checking it now, if one is. */
  check: CheckTicket | null;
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
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(opts: { now?: () => number; log?: (line: string) => void } = {}) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** The end of its pause while it is paused or its check is in flight; null when it may be called. */
  blockedUntil(ref: string): number | null {
    const state = this.models.get(ref);
    if (!state || state.until === null) return null;
    return state.check !== null || this.now() < state.until ? state.until : null;
  }

  /** The end of its pause while that is still ahead: what is shown. */
  pausedUntil(ref: string): number | null {
    const until = this.blockedUntil(ref);
    return until !== null && this.now() < until ? until : null;
  }

  /** An attempt on the model starts. Its ticket when it is the model's check
   *  (its pause is over and no other attempt is checking it); null otherwise. */
  begin(ref: string): CheckTicket | null {
    const state = this.models.get(ref);
    if (!state || state.until === null || state.check !== null || this.now() < state.until) return null;
    state.check = { ref };
    this.log(`model check: ${ref}`);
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
      if (check) state.check = null;
      return;
    }
    const counted = how !== "succeeded" && countsAgainstModel(how.error);
    if (check) {
      state.check = null;
      // Answered, or answered about the request itself: the provider is up.
      if (how === "succeeded" || (!counted && isAnsweredLlmError(how.error))) return this.back(ref, state);
      // A failure no rule names says nothing: the next attempt checks again.
      if (!counted) return;
      state.length = Math.min(state.length * 2, LONGEST_PAUSE_MS);
      state.until = this.now() + state.length;
      this.log(`model paused again: ${ref} for ${state.length / 60_000} min`);
      return;
    }
    if (how === "succeeded") {
      state.failures = [];
      // Every model left was paused, so it was called anyway, and it answered.
      if (state.until !== null && state.check === null) this.back(ref, state);
      return;
    }
    if (!counted || state.until !== null) return;
    const now = this.now();
    state.failures = [...state.failures.filter((at) => now - at <= PAUSE_FAILURE_WINDOW_MS), now];
    if (state.failures.length < PAUSE_AFTER_FAILURES) return;
    state.failures = [];
    state.until = now + state.length;
    this.log(`model paused: ${ref} for ${state.length / 60_000} min after ${PAUSE_AFTER_FAILURES} failures`);
  }

  /** Every pause ends: Settings were saved, and the provider may be fixed. */
  clear(): void {
    this.models.clear();
  }

  private back(ref: string, state: ModelState): void {
    this.models.set(ref, { failures: [], until: null, length: FIRST_PAUSE_MS, check: null });
    if (state.until !== null) this.log(`model back: ${ref}`);
  }

  private stateOf(ref: string): ModelState {
    let state = this.models.get(ref);
    if (!state) this.models.set(ref, state = { failures: [], until: null, length: FIRST_PAUSE_MS, check: null });
    return state;
  }
}
