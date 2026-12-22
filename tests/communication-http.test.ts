import { expect, test } from "bun:test";
import { buildApp } from "../src/server/app/http-app.js";
import type { AppDeps } from "../src/server/app/deps.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { readSse } from "./helpers/sse.js";
import type { AgentMessageDto, SseEventPayloadMap } from "../src/shared/api-contracts.js";
import { contentOf } from "./helpers/typed.js";
function fixture(overrides: Partial<AppDeps> = {}) {
  const env = freshAgentEnv("mandate-http-transfer-");
  const sse = new AgentSseEmitter();
  const snapshot = { generatedAt: "fixture", sessions: [] };
  const deps = {
    config: { agent: { compressionThresholdTokens: 100000 } },
    agentStore: env.agentStore, store: env.store, scopes: { manager: {} }, sse,
    getSnapshot: () => snapshot, getProjectsState: () => [], heartbeatMs: 60000,
    getSnapshotError: () => ({ message: "fixture polling error" }),
    canvasStore: { getById: () => ({ id: "canvas", html: "<p>Document content</p>".repeat(1000) }) },
    ...overrides
  } as unknown as AppDeps;
  return { ...env, sse, snapshot, deps, ...buildApp(deps) };
}

function appendAssistant(env: ReturnType<typeof fixture>, threadId: string): AgentMessageDto {
  const text = "Assistant text. ".repeat(1000);
  return env.agentStore.appendMessage({
    threadId, role: "assistant", source: "self",
    content: {
      type: "assistant", text,
      toolCalls: [{ toolCallId: "call-1", toolName: "read_file", args: { path: "file.ts" } }],
      sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text }, { type: "reasoning", text: "continuation data" }] }]
    }
  });
}

test("Canvas revalidation preserves validators and Vary across gzip, identity and CORS", async () => {
  const env = fixture();
  const url = "/api/canvas/canvas";
  const origin = "http://localhost:4173";
  const response = await env.app.request(url, { headers: { "Accept-Encoding": "gzip", Origin: origin } });
  expect(response.headers.get("Content-Encoding")).toBe("gzip");
  const etag = response.headers.get("ETag")!;
  expect(etag).toStartWith('W/"');
  await response.arrayBuffer();
  for (const encoding of ["gzip", "identity"]) {
    const cached = await env.app.request(url, {
      headers: { "Accept-Encoding": encoding, Origin: origin, "If-None-Match": etag }
    });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
    expect(cached.headers.get("Content-Encoding")).toBeNull();
    expect(cached.headers.get("ETag")).toBe(etag);
    expect(cached.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(cached.headers.get("Vary")).toBe(response.headers.get("Vary"));
    expect(cached.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  }
});

test("SSE boot state and live updates arrive uncompressed without leaking SDK data", async () => {
  const env = fixture();
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const message = appendAssistant(env, thread.id);
  const response = await env.app.request("/api/events", { headers: { "Accept-Encoding": "gzip" } });
  const events = readSse(response);
  try {
    expect(response.headers.get("Content-Encoding")).toBeNull();
    // Publish before reading the bootstrap: a slow reader must not lose events.
    env.sse.emit("agentMessageAppended", { threadId: thread.id, message });
    const texts: string[] = [];
    const { found, seen } = await events.until((frame) => {
      texts.push(frame.text);
      return frame.event === "agentMessageAppended";
    });
    expect(seen.some((event) => event === "snapshot" || event === "snapshotFull")).toBe(true);
    expect(seen).toContain("projectsState");
    expect(texts.join("\n")).toContain("fixture polling error");
    const data = found.data as SseEventPayloadMap["agentMessageAppended"];
    expect(data.message.id).toBe(message.id);
    expect(data.message).not.toHaveProperty("supersededBySummaryId");
    expect(contentOf(data.message, "assistant").text).toBe(contentOf(message, "assistant").text);
    expect(data.message.content).not.toHaveProperty("sdkAssistantMessages");
    expect(message.content).toHaveProperty("sdkAssistantMessages");
  } finally {
    await events.close();
  }
  expect(env.sse.sinkCount).toBe(0);
});

test("terminal WebSocket upgrades still deliver binary output", async () => {
  const env = fixture({ tmuxRuntime: {
    attachViewer: (_paneId: string, ws: { send: (data: Uint8Array) => void }) => {
      ws.send(new TextEncoder().encode("terminal fixture"));
      return { detach() {}, async handleMessage() {} };
    }
  } as unknown as AppDeps["tmuxRuntime"] });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: env.app.fetch, websocket: env.websocket });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/terminal?paneId=%251`);
  ws.binaryType = "arraybuffer";
  try {
    const output = await new Promise<string>((resolve, reject) => {
      ws.onmessage = (event) => resolve(new TextDecoder().decode(event.data));
      ws.onerror = () => reject(new Error("WebSocket upgrade failed"));
    });
    expect(output).toBe("terminal fixture");
  } finally {
    ws.close();
    server.stop(true);
  }
});

test("a terminal page's frames reach its viewer in the order sent, and its close lets the viewer go", async () => {
  const handled: string[] = [];
  let detached = 0;
  const env = fixture({ tmuxRuntime: {
    attachViewer: () => ({ detach() { detached++; }, async handleMessage(data: unknown) { handled.push(String(data)); } })
  } as unknown as AppDeps["tmuxRuntime"] });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: env.app.fetch, websocket: env.websocket });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/terminal?paneId=%251`);
  try {
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("WebSocket upgrade failed")); });
    for (const frame of ["fit", "resize", "typed"]) ws.send(frame);
    for (let i = 0; i < 200 && handled.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(handled).toEqual(["fit", "resize", "typed"]);
    ws.close();
    for (let i = 0; i < 200 && detached === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(detached).toBe(1);
  } finally {
    server.stop(true);
  }
});
