import { afterEach, expect, test } from "bun:test";
import { waitUntil } from "./helpers/wait.js";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

/** A server on this machine's loopback that answers every request (by
 *  default with "ok"). */
function loopbackServer(answer: () => Response = () => new Response("ok")) {
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => { requests.push(req.url); return answer(); } });
  cleanups.push(() => server.stop(true));
  return { port: server.port, requests };
}

async function fetchInWorker(url: string, init?: RequestInit, Kind: typeof Worker = Worker): Promise<{ ok: boolean; status?: number; message?: string }> {
  const worker = new Kind(new URL("./helpers/fetch-in-worker.ts", import.meta.url).href);
  cleanups.push(() => worker.terminate());
  const answers: Array<Record<string, unknown>> = [];
  worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => { answers.push(event.data); };
  await waitUntil(() => answers.length > 0, { interval: 25, label: "the worker's first message" });
  worker.postMessage({ url, init });
  await waitUntil(() => answers.length > 1, { timeout: 10_000, interval: 25, label: "the worker's answer" });
  return answers[1] as { ok: boolean; status?: number; message?: string };
}

// The Worker class the setup's guard extends: a worker without the guard.
const UnguardedWorker = Object.getPrototypeOf(Worker) as typeof Worker;

/** Whether a request to a stub that names a proxy reaches that proxy from a
 *  worker without the guard. Not when the shell's NO_PROXY already lists the
 *  loopback (or "*"): fetch goes direct then anyway, and the test below could
 *  not tell a guard that sends requests direct from one that does not. */
async function proxyStandsBetween(): Promise<boolean> {
  try {
    const local = loopbackServer();
    const proxy = loopbackServer(() => new Response("from the proxy", { status: 502 }));
    const answer = await fetchInWorker(`http://127.0.0.1:${local.port}/`, { proxy: `http://127.0.0.1:${proxy.port}` } as RequestInit, UnguardedWorker);
    return answer.status === 502 && proxy.requests.length === 1;
  } finally {
    for (const c of cleanups.splice(0).reverse()) await c();
  }
}

// No proxy stands between a worker and the stubs: a proxy cannot reach this
// machine's loopback, so in a shell that names one (HTTP_PROXY) every model
// call to a stub would fail. The proxy here is named on the request itself,
// which the shell's proxy variables cannot change.
test.if(await proxyStandsBetween())("a worker reaches the loopback stubs directly, past any proxy", async () => {
  const local = loopbackServer();
  const proxy = loopbackServer(() => new Response("from the proxy", { status: 502 }));
  const through = { proxy: `http://127.0.0.1:${proxy.port}` } as RequestInit;
  expect(await fetchInWorker(`http://127.0.0.1:${local.port}/`, through)).toEqual({ ok: true, status: 200 });
  // A request that follows no redirect is passed on unchanged otherwise: direct too.
  expect(await fetchInWorker(`http://127.0.0.1:${local.port}/`, { ...through, redirect: "manual" })).toEqual({ ok: true, status: 200 });
  expect(proxy.requests).toStrictEqual([]);
  expect(local.requests).toHaveLength(2);
}, 30_000);
