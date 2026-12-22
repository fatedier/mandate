import { describe, expect, test } from "bun:test";
import {
  llmAttemptMetadata,
  runLlmCandidates,
  type LlmAttempt
} from "../src/server/modules/llm/run-candidates.js";
import { decideLlmFailure, LLM_ATTEMPTS_PER_CANDIDATE } from "../src/server/modules/llm/retry-policy.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";

const overloaded = () => Object.assign(new Error("Overloaded"), { status: 529 });
const timedOut = () => new Error("The operation timed out.");
// As they reach the runner from a streamed call (probed through the AI SDK and
// collectStream on Bun 1.4.2 and 1.4.3): Bun's fetch error, wrapped. A failed
// lookup — what a call throws while DNS is down — keeps its message:
const unresolved = () => {
  const fetchError = Object.assign(new TypeError("getaddrinfo ENOTFOUND api.kilo.ai"), { code: "ENOTFOUND" });
  return Object.assign(new Error(fetchError.message), { cause: fetchError });
};
type Script = Record<string, Array<Error | string>>;

/** Runs the candidates against a per-candidate script: an Error entry fails that
 *  attempt, a string entry succeeds with that value. Returns the value (or the
 *  thrown error) plus every attempt in order, so a test can assert the path. */
async function run(
  script: Script,
  options: {
    onFailure?: Parameters<typeof runLlmCandidates<string, string>>[0]["onFailure"];
    signal?: AbortSignal;
    /** Runs inside the retry wait, after it is recorded. */
    duringWait?: () => void;
  } = {}
) {
  const calls: string[] = [];
  const waits: number[] = [];
  const queues = Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
  let value: string | undefined;
  let error: unknown;
  try {
    value = await runLlmCandidates<string, string>({
      candidates: Object.keys(script),
      attempt: async (candidate, at) => {
        calls.push(`${candidate}#${at.attempt}`);
        const next = queues[candidate]!.shift();
        if (next === undefined) throw new Error(`script for ${candidate} ran out`);
        if (next instanceof Error) throw next;
        return next;
      },
      onFailure: options.onFailure,
      signal: options.signal,
      wait: async (ms) => { waits.push(ms); options.duringWait?.(); }
    });
  } catch (err) {
    error = err;
  }
  return { value, error, calls, waits };
}

describe("runLlmCandidates — the shared policy", () => {
  // Each script's path: the value the run returns and every attempt it made.
  const paths: { name: string; script: Script; value: string; calls: string[] }[] = [
    { name: "a first attempt that succeeds is the only call",
      script: { primary: ["ok"], backup: ["unused"] }, value: "ok", calls: ["primary#1"] },
    { name: "a retryable failure is retried once on the same model before any fallback",
      script: { primary: [overloaded(), "primary ok"], backup: ["backup ok"] }, value: "primary ok", calls: ["primary#1", "primary#2"] },
    { name: "after the same-model retry also fails, it moves to the fallback",
      script: { primary: [overloaded(), overloaded()], backup: ["backup ok"] }, value: "backup ok", calls: ["primary#1", "primary#2", "backup#1"] },
    { name: "a timeout goes straight to the fallback — the failed attempt already waited",
      script: { primary: [timedOut()], backup: ["backup ok"] }, value: "backup ok", calls: ["primary#1", "backup#1"] }
  ];

  test.each(paths)("$name", async ({ script, value, calls }) => {
    const r = await run(script);
    expect(r.value).toBe(value);
    expect(r.calls).toStrictEqual(calls);
  });

});

describe("runLlmCandidates — a provider the network cannot reach", () => {
  test("an abort while waiting out the network ends the run", async () => {
    const controller = new AbortController();
    const error = unresolved();
    const r = await run(
      { primary: [error, "must not be reached"], backup: ["unused"] },
      { signal: controller.signal, duringWait: () => controller.abort() }
    );
    expect(r.waits).toStrictEqual([2000]);
    expect(r.calls).toStrictEqual(["primary#1"]);
    expect(r.error).toBe(error);
  });
});

describe("runLlmCandidates — caller hooks", () => {
  test("a fallback asked for with nothing left to fall back to ends the run with that error", async () => {
    const first = overloaded();
    const r = await run({ only: [first, "never"] }, { onFailure: () => "fallback" });
    expect(r.error).toBe(first);
    expect(r.calls).toStrictEqual(["only#1"]);
  });
});

describe("decideLlmFailure", () => {
  const at = (attempt: number, hasNext: boolean): LlmAttempt => ({ candidateIndex: 0, attempt, hasNext });

  test("one retry per candidate, with or without a fallback", () => {
    expect(LLM_ATTEMPTS_PER_CANDIDATE).toBe(2);
    expect(decideLlmFailure(overloaded(), at(1, true)).decision).toBe("retry");
    expect(decideLlmFailure(overloaded(), at(1, false)).decision).toBe("retry");
    expect(decideLlmFailure(overloaded(), at(2, true)).decision).toBe("fallback");
    expect(decideLlmFailure(overloaded(), at(2, false)).decision).toBe("throw");
  });

});

describe("llmAttemptMetadata", () => {
  const fields = { provider: "codex", model: "gpt-5.5" };

  test("the first candidate's first attempt adds nothing", () => {
    expect(llmAttemptMetadata({ candidateIndex: 0, attempt: 1, hasNext: true }, fields)).toEqual({});
  });

});

describe("runLlmCandidates — a paused model is skipped while another is left", () => {
  // Candidates are model names; each is "x/<name>" to the pause record.
  const named = (candidate: string) => `x/${candidate}`;
  function pausesAt(start = 0) {
    const clock = { now: start };
    const record = new ModelPauses({ now: () => clock.now });
    const trip = (name: string) => { for (let i = 0; i < 3; i++) record.end(named(name), null, { error: timedOut() }); };
    return { clock, record, trip };
  }
  type Step = Error | string | ((signal?: AbortController) => Promise<string>);
  async function pausedRun(record: ModelPauses, script: Record<string, Step[]>, opts: { modelOf?: (c: string) => string | null; abort?: AbortController; duringWait?: () => void; readOnly?: boolean } = {}) {
    const calls: string[] = [];
    const attempts: LlmAttempt[] = [];
    const skips: Array<[string, number]> = [];
    const queues = Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
    let value: string | undefined;
    let error: unknown;
    try {
      value = await runLlmCandidates<string, string>({
        candidates: Object.keys(script),
        pauses: { record, modelOf: opts.modelOf ?? named, ...(opts.readOnly ? { readOnly: true } : {}) },
        onSkip: (candidate, index) => skips.push([candidate, index]),
        signal: opts.abort?.signal,
        wait: async () => { opts.duringWait?.(); },
        attempt: async (candidate, at) => {
          calls.push(candidate);
          attempts.push(at);
          const next = queues[candidate]!.shift();
          if (next === undefined) throw new Error(`script for ${candidate} ran out`);
          if (next instanceof Error) throw next;
          if (typeof next === "function") return next(opts.abort);
          return next;
        }
      });
    } catch (err) {
      error = err;
    }
    return { value, error, calls, attempts, skips };
  }

  test("a model another call pauses while this one waits to retry it is not retried", async () => {
    const p = pausesAt();
    const r = await pausedRun(p.record, { p: [unresolved(), "would answer"], f: ["fallback ok"] }, { duringWait: () => p.trip("p") });
    expect([r.value, r.calls]).toEqual(["fallback ok", ["p", "f"]]);
  });

});
