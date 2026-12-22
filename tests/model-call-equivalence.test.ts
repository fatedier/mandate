import { expect, test } from "bun:test";
import { PATHS, candidateFor, env, ready, releaseEnvsAfterEach, rows, step, untimed } from "./helpers/model-call-equivalence.js";

// A wake step's model call behaves the same with its stream on the
// model-call worker as on this thread: the same request on the wire, the
// same result, the same push events, the same Activity row, and the same
// retries. Stops, concurrent streams and lost workers:
// model-call-equivalence-stops.test.ts.

releaseEnvsAfterEach();

test("a stream error with no words, only a status and a kind, is retried, as on this thread", async () => {
  const overloaded = { code: 503, type: "overloaded_error" };
  // The custom chat path hands the error on as the provider's raw body; the
  // Kilo one as a stream error whose fields a step's wrapping drops.
  const cases: Array<[number, { code: number; type: string }]> = [[2, overloaded], [5, overloaded], [5, { code: 429, type: "rate_limit_error" }], [5, { code: 500, type: "server_error" }]];
  for (const [path, shape] of cases) {
    {
      const outcome = async (worker: boolean) => {
        const e = env();
        const c = candidateFor(e.store, PATHS(e.stub.url)[path]![1]);
        if (worker) await ready(e, c);
        e.stub.next(() => new Response(`data: ${JSON.stringify({ error: { message: "", ...shape } })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
        const r = await step(e, c, { worker });
        return { r: untimed(r), requests: e.stub.bodies.length, rows: rows(e.store) };
      };
      const here = await outcome(false);
      expect([path, shape.code, here.requests]).toEqual([path, shape.code, 2]);
      expect(await outcome(true)).toEqual(here);
    }
  }
}, 60_000);

test("a step offered no tools sends the same request on every provider path", async () => {
  for (const [name, snapshot] of PATHS("http://127.0.0.1:1")) {
    const here = env(); const there = env();
    const a = candidateFor(here.store, { ...snapshot, baseURL: snapshot.baseURL!.replace("http://127.0.0.1:1", here.stub.url) });
    const b = candidateFor(there.store, { ...snapshot, baseURL: snapshot.baseURL!.replace("http://127.0.0.1:1", there.stub.url) });
    await ready(there, b, []);
    const inProcess = await step(here, a, { worker: false, tools: [] });
    const viaWorker = await step(there, b, { worker: true, tools: [] });
    expect([name, untimed(viaWorker)]).toEqual([name, untimed(inProcess)]);
    expect([name, there.stub.bodies[0]!.body]).toEqual([name, here.stub.bodies[0]!.body]);
  }
}, 60_000);
