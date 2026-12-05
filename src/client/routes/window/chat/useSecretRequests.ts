import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import type { AgentMessage } from "@/store/agent-chat";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useThreadStatusStore } from "@/store/thread-status";
import { secretRequestStates, secretSettledOf, secretWithdrawnOf, type SecretRequestDto, type SecretRequestsResponse } from "@shared/secrets";

const NONE: SecretRequestDto[] = [];
/** A failed read is tried again after this, then twice as long each time up
 *  to RETRY_MAX_MS: a request outside the loaded rows shows only from it. */
const RETRY_MS = 3_000;
const RETRY_MAX_MS = 30_000;
const MAX_LOCALLY_SETTLED = 100;

/** Requests this browser tab already answered: kept across conversation
 *  remounts so returning to a still-running thread does not resurrect a
 *  dismissed card before the server read returns. */
const settledLocally = new Set<string>();
const settledListeners = new Set<() => void>();
let settledVersion = 0;

function subscribeSettled(listener: () => void): () => void {
  settledListeners.add(listener);
  return () => { settledListeners.delete(listener); };
}

export function markSecretRequestSettled(requestId: string): void {
  if (settledLocally.has(requestId)) return;
  settledLocally.add(requestId);
  if (settledLocally.size > MAX_LOCALLY_SETTLED) {
    const oldest = settledLocally.values().next().value;
    if (oldest !== undefined) settledLocally.delete(oldest);
  }
  settledVersion += 1;
  for (const listener of settledListeners) listener();
}

export function resetLocallySettledSecretRequests(): void {
  if (settledLocally.size === 0) return;
  settledLocally.clear();
  settledVersion += 1;
  for (const listener of settledListeners) listener();
}

/** The requests for a secret that wait on the user in a conversation: the
 *  server's, which knows them however little of the conversation is loaded
 *  and settles them the moment they are answered, read again whenever a row
 *  that asks or settles one arrives. A loaded row has a say only where the
 *  server has not had one yet: an ask that arrived after its answer was asked
 *  for, or a settling row (which can only close one). */
export function useSecretRequests(
  threadId: string | null,
  messages: readonly AgentMessage[] | undefined,
  { retryMs = RETRY_MS }: { retryMs?: number } = {}
): SecretRequestDto[] {
  const localVersion = useSyncExternalStore(subscribeSettled, () => settledVersion);
  const states = useMemo(() => (messages ? secretRequestStates(messages) : []), [messages]);
  // Change only with the rows about requests, not with every reply.
  const askedKey = useMemo(() => states.map((entry) => entry.request.requestId).join(","), [states]);
  // Every settling row loaded, its ask loaded or not (a long conversation):
  // user answers/declines, cross-thread withdrawals, and same-thread `withdraw`
  // tool results.
  const settled = useMemo(
    () => new Set((messages ?? []).flatMap((m) => {
      const s = secretSettledOf(m);
      if (s) return [s.requestId];
      const w = m.role === "tool" ? secretWithdrawnOf(m.content) : null;
      return w && (!w.threadId || w.threadId === threadId) ? [w.requestId] : [];
    })),
    [messages, threadId]
  );
  const settledKey = useMemo(() => [...settled].join(","), [settled]);
  // The personal agent publishes secret request counts on its own store and
  // under threadStatus's `agent` entry (threadId: null), not a manager's
  // `question` entry: watching both refreshes open tabs even mid-turn.
  const personalSecretKey = usePersonalAgentStore((state) =>
    threadId && state.agent?.threadId === threadId ? String(state.agent.secretRequests ?? 0) : ""
  );
  const isPersonalThread = personalSecretKey !== "";
  // A cross-thread withdrawal or another tab's answer while this thread runs a
  // turn queues its settlement row until the next step, but updates
  // threadStatus immediately.
  const waitingKey = useThreadStatusStore((state) =>
    !threadId ? "" : state.waiting
      .filter((entry) =>
        (entry.threadId === threadId && entry.kind === "question")
        || (isPersonalThread && entry.kind === "agent" && entry.threadId === null)
      )
      .map((entry) => `${entry.key}:${entry.text}`)
      .join("|")
  );
  // Reconcile after an SSE disconnect even if the summary values match.
  const [reconnects, setReconnects] = useState(0);
  useEffect(() => {
    if (!threadId) return;
    const onReconnect = () => setReconnects((n) => n + 1);
    window.addEventListener("mandate:sse-open", onReconnect);
    return () => window.removeEventListener("mandate:sse-open", onReconnect);
  }, [threadId]);
  const [fetched, setFetched] = useState<{ threadId: string; requests: SecretRequestDto[]; seen: ReadonlySet<string> } | null>(null);
  useEffect(() => {
    if (!threadId) return;
    // The asks loaded as the server is asked: its answer covers them.
    const seen = new Set(askedKey ? askedKey.split(",") : []);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = retryMs;
    const read = () => {
      fetch(api.secretRequests(threadId), { signal: controller.signal })
        .then((res) => readJson<SecretRequestsResponse>(res))
        .then((body) => { if (Array.isArray(body.requests)) setFetched({ threadId, requests: body.requests, seen }); })
        .catch(() => {
          if (controller.signal.aborted) return;
          timer = setTimeout(read, delay);
          delay = Math.min(delay * 2, RETRY_MAX_MS);
        });
    };
    read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [threadId, askedKey, settledKey, waitingKey, personalSecretKey, reconnects, retryMs]);
  return useMemo(() => {
    void localVersion;
    if (!threadId) return NONE;
    const answer = fetched?.threadId === threadId ? fetched : null;
    const loaded = new Map(states.map((entry) => [entry.request.requestId, entry]));
    const open = (answer?.requests ?? []).filter((request) =>
      !settled.has(request.requestId)
      && !settledLocally.has(request.requestId)
      && (loaded.get(request.requestId)?.state ?? "open") === "open");
    for (const entry of states) {
      if (entry.state !== "open" || settledLocally.has(entry.request.requestId) || answer?.seen.has(entry.request.requestId)) continue;
      if (!open.some((request) => request.requestId === entry.request.requestId)) open.push(entry.request);
    }
    return open.length === 0 ? NONE : open;
  }, [threadId, states, settled, fetched, localVersion]);
}
