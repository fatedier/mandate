import { resolveBunWorkerSpec, startOneShotWorker } from "../../platform/process/bun-worker.js";
import type { SearchFound, SearchReads } from "./history-store.js";

/** The worker's path in the build: scripts/build-binary.ts makes it an
 *  entrypoint of the binary by this name. */
export const HISTORY_SEARCH_WORKER_ENTRY = "./src/server/modules/agent/history-search-worker.ts";

function workerSpec(): string {
  return resolveBunWorkerSpec(HISTORY_SEARCH_WORKER_ENTRY, "./history-search-worker.ts", import.meta.url);
}

type Answer = { ok: true; found: SearchFound } | { ok: false; message: string };

/**
 * A search's reads (runSearchReads) in a worker of its own, which opens the
 * database read-only beside the server's connection: a search over every
 * project's word matches reads thousands of rows, seconds when they are not
 * in memory, and on the server's thread that held every request, terminal
 * and agent. A worker per search; nothing outlives it.
 */
export async function runSearchReadsAway(dbPath: string, reads: SearchReads): Promise<SearchFound> {
  const answer = await startOneShotWorker<{ dbPath: string; reads: SearchReads }, Answer>(
    workerSpec(),
    { dbPath, reads }
  ).done;
  if (answer.ok) return answer.found;
  throw new Error(answer.message);
}
