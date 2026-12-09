import { errorText } from "../../../shared/error-text.js";

/** Resolves a Bun Worker entrypoint: inside a compiled binary (`/$bunfs/`),
 *  `scripts/build-binary.ts` registers the entrypoint by its build path; from
 *  source, resolve the sibling worker file relative to `callerMetaUrl`. */
export function resolveBunWorkerSpec(
  compiledEntry: string,
  relativeWorkerFile: string,
  callerMetaUrl: string
): string {
  return callerMetaUrl.includes("/$bunfs/")
    ? compiledEntry
    : new URL(relativeWorkerFile, callerMetaUrl).href;
}

/** Runs one request/response cycle on a dedicated Bun Worker and guarantees
 *  termination on message, error, `AbortSignal`, or explicit `stop()`. */
export function startOneShotWorker<TReq, TRes>(
  spec: string,
  message: TReq,
  options?: {
    signal?: AbortSignal;
    stopError?: () => Error;
  }
): { done: Promise<TRes>; stop(): void } {
  const signal = options?.signal;
  if (signal?.aborted) {
    return { done: Promise.reject(signal.reason), stop: () => {} };
  }
  const worker = new Worker(spec);
  let settle: ((outcome: { ok: true; value: TRes } | { ok: false; error: unknown }) => void) | null = null;
  const done = new Promise<TRes>((resolve, reject) => {
    const finish = (outcome: { ok: true; value: TRes } | { ok: false; error: unknown }) => {
      if (!settle) return;
      settle = null;
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };
    const onAbort = () => finish({ ok: false, error: signal!.reason });
    settle = finish;
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  worker.onmessage = (event: MessageEvent<TRes>) => settle?.({ ok: true, value: event.data });
  worker.onerror = (event: ErrorEvent) => settle?.({ ok: false, error: new Error(errorText(event.error ?? event.message)) });
  worker.postMessage(message);
  return {
    done,
    stop: () => settle?.({ ok: false, error: options?.stopError?.() ?? new Error("worker stopped") })
  };
}
