import http from "node:http";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Config } from "../src/server/config.js";
import type { MandateStore } from "../src/server/app/store.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { truncateToolResultContent } from "../src/server/platform/db/tool-result-truncate.js";

const RETENTION = { chatRetentionDays: 90, chatMaxTableBytes: 512 * 1024 * 1024, chatToolResultHeadChars: 2000 };

function freshApp(
  rowCount: number,
  result: (i: number) => unknown = (i) => `x${i}`.repeat(3000),
  opts: { storageCleanupYield?: () => Promise<void> } = {}
) {
  const db = new Database(":memory:");
  db.exec(`
    create table agent_messages (
      id text primary key, thread_id text not null, seq integer not null,
      role text not null, source text not null default 'user',
      content text not null, created_at text not null
    );
  `);
  const insert = db.prepare(
    "insert into agent_messages (id, thread_id, seq, role, source, content, created_at) values (?,?,?,?,?,?,?)"
  );
  for (let i = 0; i < rowCount; i += 1) {
    insert.run(
      `m${i}`, "t1", i, "tool", "tool",
      JSON.stringify({ type: "tool_result", toolCallId: `c${i}`, toolName: "bash", result: result(i) }),
      "2020-01-01T00:00:00.000Z"
    );
  }

  const app = new Hono();
  mountSettingsRoutes(app, {
    store: { db } as unknown as MandateStore,
    config: { retention: RETENTION } as unknown as Config,
    ...(opts.storageCleanupYield ? { storageCleanupYield: opts.storageCleanupYield } : {})
  });
  return { app, db };
}

function backlog(db: Database): number {
  const rows = db.prepare("select content from agent_messages").all() as Array<{ content: string }>;
  return rows.filter((r) => truncateToolResultContent(r.content, 2000) !== null).length;
}

test("cleanup rejects a request that carries no JSON content type", async () => {
  const { app, db } = freshApp(3);

  // The route asks for a content type a browser only sends after a preflight,
  // on top of the server's check of where a write comes from.
  const res = await app.request("/api/storage/cleanup", { method: "POST" });

  expect(res.status).toBe(415);
  expect(backlog(db)).toBe(3);
});

test("cleanup drains multi-chunk tool results including sparse rowid gaps and rejects concurrent runs with 409", async () => {
  const { app, db } = freshApp(600);
  // Insert an oversized row after a huge rowid gap to verify gap jumping.
  db.prepare(
    "insert into agent_messages (rowid, id, thread_id, seq, role, source, content, created_at) values (?,?,?,?,?,?,?,?)"
  ).run(
    5_000_000, "m_far", "t1", 600, "tool", "tool",
    JSON.stringify({ type: "tool_result", toolCallId: "c_far", toolName: "bash", result: "z".repeat(4000) }),
    "2020-01-01T00:00:00.000Z"
  );

  const firstPromise = app.request("/api/storage/cleanup", {
    method: "POST",
    headers: { "content-type": "application/json" }
  });
  const secondRes = await app.request("/api/storage/cleanup", {
    method: "POST",
    headers: { "content-type": "application/json" }
  });
  const firstRes = await firstPromise;

  expect(secondRes.status).toBe(409);
  expect(firstRes.status).toBe(200);
  const body = await firstRes.json() as { ok: boolean; truncated: number };
  expect(body.ok).toBe(true);
  expect(body.truncated).toBe(601);
  expect(backlog(db)).toBe(0);

  // Lock is released once the first cleanup completes.
  const thirdRes = await app.request("/api/storage/cleanup", {
    method: "POST",
    headers: { "content-type": "application/json" }
  });
  expect(thirdRes.status).toBe(200);
  expect((await thirdRes.json() as { truncated: number }).truncated).toBe(0);
});

function httpRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("async cleanup over a real Bun socket survives past the server idleTimeout without 502 while keeping other routes responsive", async () => {
  let yields = 0;
  const { app, db } = freshApp(1200, undefined, {
    storageCleanupYield: async () => {
      yields += 1;
      // Total drain takes ~4.5s (past Bun's 1s idleTimeout / 4s sweep).
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  });
  app.get("/api/ping", (c) => c.json({ ok: true }));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 1,
    fetch: (req, bunServer) => app.fetch(req, bunServer)
  });

  try {
    const port = server.port!;
    const cleanupPromise = httpRequest(port, "POST", "/api/storage/cleanup", {
      "content-type": "application/json",
      connection: "close"
    });
    // Wait until cleanup is yielding mid-drain, then confirm another request
    // is still served promptly rather than blocked by the drain.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const pingRes = await httpRequest(port, "GET", "/api/ping", { connection: "close" });
    expect(pingRes.status).toBe(200);

    const cleanupRes = await cleanupPromise;
    expect(cleanupRes.status).toBe(200);
    const body = JSON.parse(cleanupRes.body) as { ok: boolean; truncated: number };
    expect(body.ok).toBe(true);
    expect(body.truncated).toBe(1200);
    expect(yields).toBeGreaterThanOrEqual(3);
    expect(backlog(db)).toBe(0);
  } finally {
    server.stop(true);
  }
}, 15_000);
