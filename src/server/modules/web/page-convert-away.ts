import { resolveBunWorkerSpec, startOneShotWorker } from "../../platform/process/bun-worker.js";
import type { ConvertedPage } from "./page-convert.js";
import { PageError } from "./page-fetch.js";

type Answer = { ok: true; page: ConvertedPage } | { ok: false; message: string };

/** The worker's path in the build: scripts/build-binary.ts makes it an
 *  entrypoint of the binary by this name. */
export const PAGE_CONVERT_WORKER_ENTRY = "./src/server/modules/web/page-convert-worker.ts";

function workerSpec(): string {
  return resolveBunWorkerSpec(PAGE_CONVERT_WORKER_ENTRY, "./page-convert-worker.ts", import.meta.url);
}

/**
 * convertPage in a worker of its own, so a large page never holds the main
 * thread; a stop ends the worker at once and rejects with the stop's reason.
 * A worker per page: starting one and loading Defuddle in it costs about
 * 60 ms, little beside the read itself, and ending it is the only way to stop
 * a conversion part way.
 */
export async function convertPageAway(
  input: { finalUrl: string; contentType: string; body: Uint8Array },
  signal?: AbortSignal
): Promise<ConvertedPage> {
  const answer = await startOneShotWorker<typeof input, Answer>(workerSpec(), input, { signal }).done;
  if (answer.ok) return answer.page;
  // A page that cannot be read says why, as one read on this thread would.
  throw new PageError(answer.message);
}
