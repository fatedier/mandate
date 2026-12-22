import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { Page } from "playwright";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events";
import { mountSseRoutes } from "../src/server/modules/sse/sse-routes";
import type { ProjectStateDto, WorkspaceSnapshot } from "../src/shared/api-contracts";
import { managerThread, startWorkspaceFixture, WORKER_PANE_PATH, WORKER_PATH, workerPath } from "./helpers/workspace-fixture";
import { browserForFile } from "./helpers/browser";
import { trackPageErrors } from "./helpers/page-diagnostics";
import { terminalsAtPaneSize } from "./helpers/terminal-display.js";
import { waitFor } from "./helpers/wait.js";


const browser = browserForFile();

async function navigate(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState(history.state, "", path);
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }, path);
}

async function open(configurePage?: (page: Page) => Promise<void>) {
  let snapshot: WorkspaceSnapshot;
  let projects: ProjectStateDto[];
  const sse = new AgentSseEmitter();
  const app = new Hono();
  const disconnects = new Set<() => void>();
  // The thread that owns zoom-worker, so its page (the worker's panel) shows.
  mountSseRoutes(app, { sse, getSnapshot: () => snapshot, getProjectsState: async () => projects, getManagerThreads: () => [managerThread], heartbeatMs: 10000 });
  // Production SSE routes over real HTTP, with an explicit connection close
  // for reconnect checks. All other APIs use deterministic workspace fixtures.
  const fixture = startWorkspaceFixture(undefined, async (request) => {
    const response = await app.fetch(request);
    const reader = response.body!.getReader();
    let closed = false;
    let disconnect = () => {};
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        disconnect = () => {
          if (closed) return;
          closed = true;
          controller.close();
          void reader.cancel();
          disconnects.delete(disconnect);
        };
        disconnects.add(disconnect);
        // A dropped stream is reopened by the browser after the stream's
        // `retry` (three seconds when it names none): this one names 50 ms,
        // so a reconnect check waits for nothing but the reconnect.
        controller.enqueue(new TextEncoder().encode("retry: 50\n\n"));
        try {
          while (!closed) {
            const chunk = await reader.read();
            if (closed) break;
            if (chunk.done) { disconnect(); break; }
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          if (!closed) controller.error(error);
        } finally { disconnects.delete(disconnect); }
      },
      cancel() { closed = true; disconnects.delete(disconnect); return reader.cancel(); }
    }), { headers: response.headers });
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const state = fixture.connectState();
  projects = state.projects;
  snapshot = state.snapshot;
  snapshot.snapshotVersion = { epoch: "browser-fixture", revision: 1 };
  snapshot.generatedAt = "initial";
  snapshot.sessions[0]!.windows[0]!.panes = [{
    paneId: "%0", paneIndex: 0, paneWidth: 80, paneHeight: 24,
    currentPath: "/tmp/fixture", currentCommand: "zsh", paneTitle: "Fixture terminal", preview: "Initial preview"
  }];
  snapshot.sessions[0]!.windows[1]!.panes = [{ paneId: "%1", preview: "Unchanged terminal\n".repeat(3000) }];
  const requests: string[] = [];
  const errors = trackPageErrors(page);
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.addInitScript(() => {
    const stats = { full: 0, patch: 0 };
    Object.assign(window, { snapshotFrames: stats });
    const Original = window.EventSource;
    window.EventSource = class extends Original {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        this.addEventListener("snapshotFull", () => { stats.full++; });
        this.addEventListener("snapshotPatch", () => { stats.patch++; });
      }
    };
  });
  await terminalsAtPaneSize(page);
  await configurePage?.(page);
  await page.goto(fixture.baseUrl + workerPath("terminal"));
  await waitFor(page.getByText("Initial preview", { exact: true }));
  return {
    page, sse, requests, fixture,
    snapshot: () => structuredClone(snapshot),
    publish(next: WorkspaceSnapshot) { snapshot = next; sse.emit("snapshot", next); },
    disconnect() { for (const disconnect of [...disconnects]) disconnect(); },
    async close() {
      await page.close();
      for (const disconnect of [...disconnects]) disconnect();
      fixture.stop();
      expect(errors).toEqual([]);
    }
  };
}

function update(snapshot: WorkspaceSnapshot, text: string, revision: number): WorkspaceSnapshot {
  const next = structuredClone(snapshot);
  next.snapshotVersion = { epoch: "browser-fixture", revision };
  next.sessions[0]!.windows[0]!.panes = [{ paneId: "%0", paneIndex: 0, paneTitle: "Fixture terminal", preview: text }];
  return next;
}

test("window patches update previews and status, including removal and reappearance", async () => {
  const env = await open();
  try {
    // The fixture's window is working: its Terminal tab carries the live dot.
    expect(await env.page.getByRole("tab", { name: "Terminal", exact: true }).locator(".bg-live").count()).toBe(1);
    const next = update(env.snapshot(), "Live preview", 2);
    next.sessions[0]!.windows[0]!.aggregate = { status: "done" };
    env.publish(next);
    await waitFor(env.page.getByText("Live preview", { exact: true }));
    expect(await env.page.getByRole("tab", { name: "Terminal", exact: true }).locator(".bg-live").count()).toBe(0);
    const removed = structuredClone(next);
    removed.sessions[0]!.windows.shift();
    removed.snapshotVersion = { epoch: "browser-fixture", revision: 3 };
    env.publish(removed);
    await waitFor(env.page.getByText("tmux window is missing", { exact: true }));
    next.snapshotVersion = { epoch: "browser-fixture", revision: 4 };
    env.publish(next);
    await waitFor(env.page.getByText("Live preview", { exact: true }));
    await navigate(env.page, "/projects/zoom-project");
    await waitFor(env.page.locator('[data-slot="worker-row"]').filter({ hasText: "Worker pane zoom" }).first());
    await navigate(env.page, workerPath("terminal"));
    await waitFor(env.page.getByText("Live preview", { exact: true }));
    expect(env.requests.filter((path) => path === "/api/windows/inspect")).toHaveLength(0);
    expect(await env.page.evaluate(() => (window as unknown as { snapshotFrames: { full: number; patch: number } }).snapshotFrames))
      .toEqual({ full: 1, patch: 3 });
  } finally { await env.close(); }
}, 15000);

test("native reconnect and invalid revision recovery both start with a fresh full snapshot", async () => {
  const env = await open();
  try {
    env.publish(update(env.snapshot(), "Before reconnect", 2));
    await waitFor(env.page.getByText("Before reconnect", { exact: true }));
    env.disconnect();
    await env.page.waitForFunction(() => (window as unknown as { snapshotFrames: { full: number } }).snapshotFrames.full === 2);
    env.publish(update(env.snapshot(), "After reconnect", 3));
    await waitFor(env.page.getByText("After reconnect", { exact: true }));
    env.sse.emit("snapshotPatch", { baseRevision: 100, revision: 101 });
    await env.page.waitForFunction(() => (window as unknown as { snapshotFrames: { full: number } }).snapshotFrames.full === 3);
    env.publish(update(env.snapshot(), "After resync", 4));
    await waitFor(env.page.getByText("After resync", { exact: true }));
    expect(env.sse.sinkCount).toBe(1);
  } finally { await env.close(); }
}, 15000);

test("Terminal metadata and geometry follow patches without reconnecting its WebSocket", async () => {
  let connections = 0;
  const inputs: string[] = [];
  let inputReceived!: () => void;
  const input = new Promise<void>((resolve) => { inputReceived = resolve; });
  // Install the WebSocket fixture before loading the page so SPA navigation
  // keeps using the intercepted constructor as well.
  const env = await open(async (page) => {
    await page.routeWebSocket("**/api/terminal?*", (socket) => {
      connections++;
      socket.onMessage((raw) => {
        const message = JSON.parse(String(raw));
        if (message.type === "input") { inputs.push(message.data); inputReceived(); }
      });
    });
  });
  try {
    await navigate(env.page, WORKER_PANE_PATH);
    await waitFor(env.page.locator('[data-terminal-status="connected"]'));
    await waitFor(env.page.getByRole("heading", { name: "zsh", exact: true }));
    await env.page.waitForFunction(() => document.querySelector(".xterm-rows")?.children.length === 24);
    const next = env.snapshot();
    Object.assign(next.sessions[0]!.windows[0]!.panes![0]!, {
      metadata: { name: "Editor", description: "", updatedAt: "later" },
      currentCommand: "vim", currentPath: "/tmp/updated", paneWidth: 100, paneHeight: 30
    });
    next.sessions[0]!.windows[0]!.windowZoomed = true;
    next.snapshotVersion = { epoch: "browser-fixture", revision: 2 };
    const width = await env.page.locator(".xterm-screen").evaluate((node) => node.getBoundingClientRect().width);
    env.publish(next);
    await waitFor(env.page.getByRole("heading", { name: "Editor", exact: true }));
    await waitFor(env.page.getByText("/tmp/updated", { exact: true }));
    await waitFor(env.page.getByText("zoomed", { exact: true }));
    await env.page.waitForFunction(() => document.querySelector(".xterm-rows")?.children.length === 30);
    const updatedWidth = await env.page.locator(".xterm-screen").evaluate((node) => node.getBoundingClientRect().width);
    // xterm rounds the screen dimensions to whole CSS pixels.
    expect(Math.abs(updatedWidth - width * 1.25)).toBeLessThanOrEqual(1);
    expect(connections).toBe(1);
    await env.page.locator(".xterm-helper-textarea").focus();
    await env.page.keyboard.press("x");
    await input;
    expect(inputs).toEqual(["x"]);
    const removed = structuredClone(next);
    removed.snapshotVersion = { epoch: "browser-fixture", revision: 3 };
    removed.sessions[0]!.windows[0]!.panes = [];
    env.publish(removed);
    await waitFor(env.page.getByText("Pane not found", { exact: true }));
    next.snapshotVersion = { epoch: "browser-fixture", revision: 4 };
    env.publish(next);
    await waitFor(env.page.getByRole("heading", { name: "Editor", exact: true }));
    await waitFor(env.page.locator('[data-terminal-status="connected"]'));
    expect(connections).toBe(2);
  } finally { await env.close(); }
}, 15000);

test("A project's worker dots and managed or standalone Terminal navigation select the current scope", async () => {
  const env = await open(async (page) => { await page.routeWebSocket("**/api/terminal?*", () => {}); });
  try {
    await env.page.route("**/api/panes/%259", (route) => route.fulfill({ json: {
      paneId: "%9", sessionName: "external", windowName: "shell", windowId: "@9",
      projectId: null, currentCommand: "bash", currentPath: "/tmp/external", paneWidth: 90, paneHeight: 25
    } }));
    await navigate(env.page, "/projects/zoom-project");
    await waitFor(env.page.locator('[aria-label="pane running"]').first());
    const next = env.snapshot();
    next.snapshotVersion = { epoch: "browser-fixture", revision: 2 };
    next.sessions[0]!.windows[1]!.aggregate = { status: "done" };
    next.sessions[0]!.windows[1]!.panes = [{
      paneId: "%1", currentCommand: "fish", currentPath: "/tmp/other", paneWidth: 90, paneHeight: 25
    }];
    env.publish(next);
    await waitFor(env.page.locator('[data-slot="worker-row"]').filter({ hasText: "other-worker" }).locator('[aria-label="pane idle"]'));
    expect(await env.page.locator('[data-slot="worker-row"]').filter({ hasText: "Worker pane zoom" }).locator(".animate-live").count()).toBe(1);
    await navigate(env.page, WORKER_PANE_PATH);
    await waitFor(env.page.getByRole("heading", { name: "zsh", exact: true }));
    await navigate(env.page, WORKER_PATH.replace("zoom-worker", "other-worker") + "/pane/%251");
    await waitFor(env.page.getByRole("heading", { name: "fish", exact: true }));
    await navigate(env.page, "/terminals/pane/%259");
    // Its tab names it; the terminal's controls end the tab row.
    const controls = env.page.locator('[data-slot="terminal-controls"] [aria-label="Terminal actions"]');
    await waitFor(controls);
    next.snapshotVersion = { epoch: "browser-fixture", revision: 3 };
    next.sessions = [];
    env.publish(next);
    await env.page.waitForFunction(() => {
      const frames = (window as unknown as { snapshotFrames: { full: number; patch: number } }).snapshotFrames;
      return frames.full + frames.patch === 3;
    });
    expect(await controls.count()).toBe(1);
    expect(await env.page.locator('[data-slot="terminal-closed"]').count()).toBe(0);
    await navigate(env.page, WORKER_PANE_PATH);
    await waitFor(env.page.getByText("Pane not found", { exact: true }));
  } finally { await env.close(); }
}, 15000);
