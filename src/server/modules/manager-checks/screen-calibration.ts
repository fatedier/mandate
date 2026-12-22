import type { Database } from "bun:sqlite";
import type {
  DecisionScreenCalibrationMap,
  DecisionScreenCalibrationModelDto,
  DecisionScreenCalibrationTaskDto
} from "../../../shared/api-contracts.js";
import type { DecisionScreenTask } from "../../../shared/settings.js";

/** Per-task policy for closed-loop adaptive calibration of two-stage
 *  decision-model screens (`monitor_check`, `tool_review`).
 *
 *  Stage 1 predicts whether Stage 2 (Judgement LLM) will flag/hold an item.
 *  Because different decision-model families have very different probability
 *  scales, each `(model_id, task)` learns its own threshold from Stage-2
 *  verdicts using inverse-propensity-weighted asymmetric Bayes cost:
 *    cost(t) = lambda * sum_{pos, p < t} w_i + sum_{neg, p >= t} w_i + 0.01 * t
 *  paired with asymmetric smoothing (instant downward drop on FN, gentle
 *  upward rise on FP) and bounded background shadow audits below threshold. */
export interface ScreenCalibrationPolicy {
  readonly warmupThreshold: number;
  readonly fallbackThreshold: number;
  readonly min: number;
  readonly max: number;
  readonly zeroPositiveCap: number;
  readonly lambda: number;
  readonly warmupSamples: number;
  readonly shadowRate: number;
  readonly windowMax: number;
  readonly maxUpwardStep: number;
  readonly upwardDamping: number;
}

export const SCREEN_CALIBRATION_POLICY: Record<DecisionScreenTask, ScreenCalibrationPolicy> = {
  monitor_check: {
    warmupThreshold: 0.15,
    fallbackThreshold: 0.4,
    min: 0.1,
    max: 0.75,
    zeroPositiveCap: 0.45,
    lambda: 8,
    warmupSamples: 15,
    shadowRate: 0.1,
    windowMax: 150,
    maxUpwardStep: 0.05,
    upwardDamping: 0.25
  },
  tool_review: {
    warmupThreshold: 0.05,
    fallbackThreshold: 0.1,
    min: 0.03,
    max: 0.4,
    zeroPositiveCap: 0.25,
    lambda: 20,
    warmupSamples: 15,
    shadowRate: 0.05,
    windowMax: 150,
    maxUpwardStep: 0.05,
    upwardDamping: 0.25
  }
};

export type ScreenThresholdSource = "manual" | "auto" | "warmup" | "default";

export interface ResolvedScreenThreshold {
  threshold: number;
  source: ScreenThresholdSource;
  /** Effective auto calibration samples collected so far for this `(model, task)`. */
  samples: number;
  /** True when an explicit manual override pinned the threshold. */
  manualOverride: boolean;
  /** Monotonic reset generation for this `(model, task)` so pre-reset
   *  in-flight observations are rejected if `reset()` runs concurrently. */
  generation: number;
}

export interface ScreenObservation {
  probability: number;
  positive: boolean;
  weight: number;
}

export interface RecordScreenObservationInput {
  /** Provider-qualified model identity (`providerId/modelId`) when available. */
  modelId: string;
  task: DecisionScreenTask;
  probability: number;
  positive: boolean;
  source: "escalated" | "shadow";
  /** Inverse sampling probability weight (`1` for escalated/warmup, `1 / shadowRate` for shadow). */
  weight?: number;
  /** Generation captured when the screen ran; stale observations after a reset are ignored. */
  expectedGeneration?: number;
  now?: Date;
}

export function initializeDecisionScreenCalibrationSchema(db: Database): void {
  db.exec(`
    create table if not exists decision_screen_observations (
      id integer primary key autoincrement,
      model_id text not null,
      task text not null,
      probability real not null,
      positive integer not null,
      weight real not null,
      source text not null,
      created_at text not null
    )
  `);
  db.exec(
    "create index if not exists idx_decision_screen_obs_model_task on decision_screen_observations (model_id, task, id desc)"
  );
  db.exec(`
    create table if not exists decision_screen_thresholds (
      model_id text not null,
      task text not null,
      threshold real not null,
      sample_count integer not null,
      positive_count integer not null,
      shadow_count integer not null,
      updated_at text not null,
      primary key (model_id, task)
    ) without rowid
  `);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function weightedQuantile(entries: readonly { value: number; weight: number }[], q: number): number {
  if (entries.length === 0) return 0;
  const sorted = [...entries].sort((a, b) => a.value - b.value);
  const totalWeight = sorted.reduce((acc, item) => acc + item.weight, 0);
  if (totalWeight <= 0) return sorted[0]!.value;
  const target = totalWeight * q;
  let cumulative = 0;
  for (const item of sorted) {
    cumulative += item.weight;
    if (cumulative >= target) return item.value;
  }
  return sorted[sorted.length - 1]!.value;
}

/** Pure threshold estimator over a model's sliding observation window.
 *  - Below `warmupSamples`, returns `warmupThreshold` (`source: "warmup"`).
 *  - With zero observed positives, caps at `min(zeroPositiveCap, p90(negatives) + 0.05)`
 *    so conservative models stay sensitive even before their first positive.
 *  - Otherwise minimizes IPW asymmetric Bayes cost over `[min, max]` in `0.02`
 *    steps, with instant downward adjustment and damped upward movement once
 *    past initial warmup convergence. */
export function computeAutoScreenThreshold(
  task: DecisionScreenTask,
  observations: readonly ScreenObservation[],
  previousThreshold: number | null,
  wasWarmup: boolean
): { threshold: number; source: "auto" | "warmup" } {
  const policy = SCREEN_CALIBRATION_POLICY[task];
  if (observations.length < policy.warmupSamples) {
    return { threshold: policy.warmupThreshold, source: "warmup" };
  }

  const positives: ScreenObservation[] = [];
  const negatives: ScreenObservation[] = [];
  for (const obs of observations) {
    if (!Number.isFinite(obs.probability) || !Number.isFinite(obs.weight) || obs.weight <= 0) continue;
    if (obs.positive) positives.push(obs);
    else negatives.push(obs);
  }

  let rawTarget: number;
  if (positives.length === 0) {
    const negCap = negatives.length >= 5
      ? weightedQuantile(negatives.map((o) => ({ value: o.probability, weight: o.weight })), 0.9) + 0.05
      : policy.warmupThreshold;
    rawTarget = clamp(Math.min(policy.zeroPositiveCap, negCap), policy.min, policy.max);
  } else {
    const minCents = Math.round(policy.min * 100);
    const maxCents = Math.round(policy.max * 100);
    const grid: number[] = [];
    for (let c = minCents; c <= maxCents; c += 2) grid.push(c / 100);
    if (grid[grid.length - 1] !== policy.max) grid.push(policy.max);

    let bestT = policy.warmupThreshold;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const t of grid) {
      let fnWeight = 0;
      for (const p of positives) {
        if (p.probability < t) fnWeight += p.weight;
      }
      let fpWeight = 0;
      for (const n of negatives) {
        if (n.probability >= t) fpWeight += n.weight;
      }
      // Small +0.01*t tie-breaker prefers the lower (safer) threshold when
      // empirical cost is identical, keeping T just above negatives.
      const cost = policy.lambda * fnWeight + fpWeight + 0.01 * t;
      if (cost < bestCost) {
        bestCost = cost;
        bestT = t;
      }
    }
    rawTarget = clamp(bestT, policy.min, policy.max);
  }

  let next = rawTarget;
  // Smooth upward transitions only after warmup has already converged once;
  // downward drops (missed positives) always apply immediately for safety.
  // Floor positive steps at 0.01 (the rounding quantum) so convergence never
  // stalls 0.01 below rawTarget due to two-decimal rounding.
  if (previousThreshold !== null && !wasWarmup && rawTarget > previousThreshold) {
    const delta = rawTarget - previousThreshold;
    const step = Math.min(delta, Math.min(policy.maxUpwardStep, Math.max(0.01, policy.upwardDamping * delta)));
    next = previousThreshold + step;
  }

  return {
    threshold: clamp(round2(next), policy.min, policy.max),
    source: "auto"
  };
}

function normalizeModelKey(modelId: string): string {
  return modelId.trim();
}

interface ThresholdRow {
  model_id: string;
  task: string;
  threshold: number;
  sample_count: number;
  positive_count: number;
  shadow_count: number;
  updated_at: string;
}

interface ObservationRow {
  probability: number;
  positive: number;
  weight: number;
  source: string;
}

function defaultTaskDto(task: DecisionScreenTask): DecisionScreenCalibrationTaskDto {
  const policy = SCREEN_CALIBRATION_POLICY[task];
  return {
    threshold: policy.warmupThreshold,
    samples: 0,
    positives: 0,
    shadows: 0,
    warmupTarget: policy.warmupSamples,
    warmupThreshold: policy.warmupThreshold,
    fallbackThreshold: policy.fallbackThreshold,
    updatedAt: null
  };
}

function rowToTaskDto(task: DecisionScreenTask, row: ThresholdRow | undefined): DecisionScreenCalibrationTaskDto {
  if (!row) return defaultTaskDto(task);
  const policy = SCREEN_CALIBRATION_POLICY[task];
  return {
    threshold: row.threshold,
    samples: row.sample_count,
    positives: row.positive_count,
    shadows: row.shadow_count,
    warmupTarget: policy.warmupSamples,
    warmupThreshold: policy.warmupThreshold,
    fallbackThreshold: policy.fallbackThreshold,
    updatedAt: row.updated_at
  };
}

/** Persistent store + bounded shadow-audit coordinator for adaptive
 *  decision-model screen thresholds. */
export class DecisionScreenCalibrationStore {
  private readonly activeShadowByTask = new Map<DecisionScreenTask, { modelKey: string; controller: AbortController }>();
  private readonly shadowAdmissionByTask = new Map<DecisionScreenTask, { free: number; busy: number }>();
  private readonly generationByKey = new Map<string, number>();
  private closed = false;

  constructor(private readonly db: Database) {}

  private generationKey(modelKey: string, task: DecisionScreenTask): string {
    return `${modelKey}\u0000${task}`;
  }

  private generationOf(modelKey: string, task: DecisionScreenTask): number {
    return this.generationByKey.get(this.generationKey(modelKey, task)) ?? 0;
  }

  private bumpGeneration(modelKey: string, task: DecisionScreenTask): void {
    const gk = this.generationKey(modelKey, task);
    this.generationByKey.set(gk, (this.generationByKey.get(gk) ?? 0) + 1);
  }

  resolveThreshold(
    modelId: string,
    task: DecisionScreenTask,
    opts: { hasSecondLook: boolean }
  ): ResolvedScreenThreshold {
    const key = normalizeModelKey(modelId);
    const policy = SCREEN_CALIBRATION_POLICY[task];
    const row = key ? this.getThresholdRow(key, task) : undefined;
    const samples = row?.sample_count ?? 0;
    const generation = key ? this.generationOf(key, task) : 0;

    if (!opts.hasSecondLook || !key) {
      return {
        threshold: policy.fallbackThreshold,
        source: "default",
        samples,
        manualOverride: false,
        generation
      };
    }

    if (row && row.sample_count >= policy.warmupSamples) {
      return {
        threshold: clamp(row.threshold, policy.min, policy.max),
        source: "auto",
        samples: row.sample_count,
        manualOverride: false,
        generation
      };
    }

    return {
      threshold: policy.warmupThreshold,
      source: "warmup",
      samples,
      manualOverride: false,
      generation
    };
  }

  /** Decides whether a below-threshold Stage-1 pass should schedule a
   *  background shadow audit. Runs during both `warmup` (so conservative models
   *  scoring between `min` and `warmupThreshold` still acquire initial labels)
   *  and `auto` (continuous FN monitoring). Returns the IPW sample weight and
   *  an AbortController when acquired, or null when skipped. Caller MUST call
   *  `releaseShadowSlot(task, controller)` in a finally block. */
  tryStartShadowAudit(
    modelId: string,
    task: DecisionScreenTask,
    probability: number,
    resolved: ResolvedScreenThreshold,
    random: () => number = Math.random
  ): { weight: number; controller: AbortController } | null {
    const picked = this.tryStartBatchShadowAudit(
      task,
      [{ modelId, probability, resolved }],
      random
    );
    return picked ? { weight: picked.weight, controller: picked.controller } : null;
  }

  /** Selects at most one eligible item from a batch of below-threshold passes
   *  for a background shadow audit with exact uniform inclusion probabilities
   *  across all K eligible items (`P(i) = min(1/K, shadowRate)`, exact IPW
   *  weight `max(K, 1/shadowRate)`). Caller MUST call `releaseShadowSlot` in finally. */
  tryStartBatchShadowAudit<T extends { modelId: string; probability: number; resolved: ResolvedScreenThreshold }>(
    task: DecisionScreenTask,
    candidates: readonly T[],
    random: () => number = Math.random
  ): { item: T; weight: number; controller: AbortController } | null {
    if (this.closed) return null;
    const policy = SCREEN_CALIBRATION_POLICY[task];
    const eligible = candidates.filter((candidate) => {
      if (candidate.resolved.manualOverride) return false;
      if (candidate.resolved.source !== "auto" && candidate.resolved.source !== "warmup") return false;
      if (!normalizeModelKey(candidate.modelId)) return false;
      return Number.isFinite(candidate.probability)
        && candidate.probability >= policy.min
        && candidate.probability < candidate.resolved.threshold;
    });
    const count = eligible.length;
    if (count === 0) return null;

    const admission = this.shadowAdmissionByTask.get(task) ?? { free: 0, busy: 0 };
    if (admission.free + admission.busy >= 10_000) {
      admission.free /= 2;
      admission.busy /= 2;
    }
    if (this.activeShadowByTask.has(task)) {
      admission.busy += count;
      this.shadowAdmissionByTask.set(task, admission);
      return null;
    }
    admission.free += count;
    this.shadowAdmissionByTask.set(task, admission);

    const batchTriggerProb = Math.min(1, count * policy.shadowRate);
    const draw = random();
    if (!Number.isFinite(draw) || draw < 0 || draw >= batchTriggerProb) return null;

    const index = Math.min(count - 1, Math.floor((draw / batchTriggerProb) * count));
    const item = eligible[index]!;
    const conditionalInclusionProb = batchTriggerProb / count;
    const admissionRate = admission.free / (admission.free + admission.busy);
    const effectiveInclusionProb = conditionalInclusionProb * admissionRate;
    const controller = new AbortController();
    this.activeShadowByTask.set(task, { modelKey: normalizeModelKey(item.modelId), controller });
    return {
      item,
      weight: Math.round((1 / effectiveInclusionProb) * 100) / 100,
      controller
    };
  }

  releaseShadowSlot(task: DecisionScreenTask, controller: AbortController): void {
    if (this.activeShadowByTask.get(task)?.controller === controller) {
      this.activeShadowByTask.delete(task);
    }
  }

  /** Aborts any in-flight background shadow audits during server shutdown. */
  shutdown(): void {
    this.closed = true;
    for (const active of this.activeShadowByTask.values()) {
      active.controller.abort();
    }
    this.activeShadowByTask.clear();
  }

  recordObservation(input: RecordScreenObservationInput): DecisionScreenCalibrationTaskDto | null {
    const key = normalizeModelKey(input.modelId);
    if (!key) return null;
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== this.generationOf(key, input.task)) {
      return null;
    }
    if (!Number.isFinite(input.probability) || input.probability < 0 || input.probability > 1) return null;
    const policy = SCREEN_CALIBRATION_POLICY[input.task];
    const weight = input.weight !== undefined && Number.isFinite(input.weight) && input.weight > 0
      ? input.weight
      : input.source === "shadow"
        ? Math.round((1 / policy.shadowRate) * 100) / 100
        : 1;
    const nowIso = (input.now ?? new Date()).toISOString();

    const run = this.db.transaction((): DecisionScreenCalibrationTaskDto => {
      const prevRow = this.getThresholdRow(key, input.task);
      const prevThreshold = prevRow ? prevRow.threshold : null;
      const wasWarmup = !prevRow || prevRow.sample_count < policy.warmupSamples;

      this.db.prepare(
        `insert into decision_screen_observations (model_id, task, probability, positive, weight, source, created_at)
         values (?, ?, ?, ?, ?, ?, ?)`
      ).run(key, input.task, input.probability, input.positive ? 1 : 0, weight, input.source, nowIso);

      // Keep only the most recent sliding window per (model_id, task).
      this.db.prepare(
        `delete from decision_screen_observations
         where model_id = ? and task = ? and id not in (
           select id from decision_screen_observations
           where model_id = ? and task = ?
           order by id desc
           limit ?
         )`
      ).run(key, input.task, key, input.task, policy.windowMax);

      const rows = this.db.prepare(
        `select probability, positive, weight, source
         from decision_screen_observations
         where model_id = ? and task = ?
         order by id desc
         limit ?`
      ).all(key, input.task, policy.windowMax) as ObservationRow[];

      const observations: ScreenObservation[] = rows.map((row) => ({
        probability: row.probability,
        positive: row.positive === 1,
        weight: row.weight
      }));
      const positiveCount = rows.reduce((acc, row) => acc + (row.positive === 1 ? 1 : 0), 0);
      const shadowCount = rows.reduce((acc, row) => acc + (row.source === "shadow" ? 1 : 0), 0);

      const computed = computeAutoScreenThreshold(input.task, observations, prevThreshold, wasWarmup);

      this.db.prepare(
        `insert into decision_screen_thresholds (model_id, task, threshold, sample_count, positive_count, shadow_count, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict(model_id, task) do update set
           threshold = excluded.threshold,
           sample_count = excluded.sample_count,
           positive_count = excluded.positive_count,
           shadow_count = excluded.shadow_count,
           updated_at = excluded.updated_at`
      ).run(key, input.task, computed.threshold, rows.length, positiveCount, shadowCount, nowIso);

      return {
        threshold: computed.threshold,
        samples: rows.length,
        positives: positiveCount,
        shadows: shadowCount,
        warmupTarget: policy.warmupSamples,
        warmupThreshold: policy.warmupThreshold,
        fallbackThreshold: policy.fallbackThreshold,
        updatedAt: nowIso
      };
    });

    return run();
  }

  listCalibration(modelIds?: readonly string[]): DecisionScreenCalibrationMap {
    const rows = this.db.prepare(
      `select model_id, task, threshold, sample_count, positive_count, shadow_count, updated_at
       from decision_screen_thresholds`
    ).all() as ThresholdRow[];

    const byModel = new Map<string, { monitor_check?: ThresholdRow; tool_review?: ThresholdRow }>();
    for (const row of rows) {
      const entry = byModel.get(row.model_id) ?? {};
      if (row.task === "monitor_check") entry.monitor_check = row;
      else if (row.task === "tool_review") entry.tool_review = row;
      byModel.set(row.model_id, entry);
    }

    const keys = modelIds && modelIds.length > 0
      ? Array.from(new Set(modelIds.map(normalizeModelKey).filter(Boolean)))
      : Array.from(byModel.keys()).sort();

    const result: DecisionScreenCalibrationMap = {};
    for (const key of keys) {
      const entry = byModel.get(key);
      const dto: DecisionScreenCalibrationModelDto = {
        monitorCheck: rowToTaskDto("monitor_check", entry?.monitor_check),
        toolReview: rowToTaskDto("tool_review", entry?.tool_review)
      };
      result[key] = dto;
    }
    return result;
  }

  reset(modelId: string, task?: DecisionScreenTask): void {
    const key = normalizeModelKey(modelId);
    if (!key) return;
    const tasks: readonly DecisionScreenTask[] = task ? [task] : ["monitor_check", "tool_review"];
    for (const t of tasks) {
      this.bumpGeneration(key, t);
      this.shadowAdmissionByTask.delete(t);
      const active = this.activeShadowByTask.get(t);
      if (active && active.modelKey === key) {
        active.controller.abort();
        this.activeShadowByTask.delete(t);
      }
    }
    const run = this.db.transaction(() => {
      if (task) {
        this.db.prepare("delete from decision_screen_observations where model_id = ? and task = ?").run(key, task);
        this.db.prepare("delete from decision_screen_thresholds where model_id = ? and task = ?").run(key, task);
      } else {
        this.db.prepare("delete from decision_screen_observations where model_id = ?").run(key);
        this.db.prepare("delete from decision_screen_thresholds where model_id = ?").run(key);
      }
    });
    run();
  }

  private getThresholdRow(modelId: string, task: DecisionScreenTask): ThresholdRow | undefined {
    const row = this.db.prepare(
      `select model_id, task, threshold, sample_count, positive_count, shadow_count, updated_at
       from decision_screen_thresholds
       where model_id = ? and task = ?`
    ).get(modelId, task) as ThresholdRow | null;
    return row ?? undefined;
  }
}
